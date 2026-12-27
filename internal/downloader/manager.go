package downloader

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sakagamijun/panelneko-reader/internal/contracts"
	"github.com/sakagamijun/panelneko-reader/internal/logger"
	"github.com/sakagamijun/panelneko-reader/internal/settings"
	"github.com/sakagamijun/panelneko-reader/internal/store"
)

var (
	sanitizeFilenameRe = regexp.MustCompile(`[<>:"/\\|?*\x00-\x1F]`)
	windowsReservedRe  = regexp.MustCompile(`(?i)^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)`)
)

const (
	chapterCompleteMarker = ".panelneko-complete"
	maxFilenameRunes      = 180
)

func SanitizeFilename(name string) string {
	clean := sanitizeFilenameRe.ReplaceAllString(name, "_")
	clean = strings.TrimSpace(clean)
	clean = strings.TrimRight(clean, ". ")
	if clean == "" || clean == "." || clean == ".." {
		return "Untitled"
	}
	if windowsReservedRe.MatchString(clean) {
		clean = "_" + clean
	}
	runes := []rune(clean)
	if len(runes) > maxFilenameRunes {
		clean = strings.TrimRight(string(runes[:maxFilenameRunes]), ". ")
		if clean == "" {
			return "Untitled"
		}
	}
	return clean
}

type runningTask struct {
	taskID     string
	cancel     context.CancelFunc
	done       chan struct{}
	downloaded atomic.Int32
	totalPages atomic.Int32
	terminal   atomic.Bool
}

type Manager struct {
	ctx                  context.Context
	cancel               context.CancelFunc
	wg                   sync.WaitGroup
	store                *store.SQLiteStore
	settings             *settings.Service
	providers            map[string]contracts.MangaProvider
	chapterSem           chan struct{}
	maxConcurrent        int
	pendingConcurrency   int
	running              map[string]*runningTask
	mu                   sync.RWMutex
	notifyMu             sync.Mutex
	emitter              func(eventName string, payload any)
	onActiveTasksChanged func(activeCount int)
	totalBytesSec        atomic.Uint64
	speedFormatted       atomic.Pointer[string]
	bytesPerSec          atomic.Uint64
	stopTicker           chan struct{}
	closeOnce            sync.Once
}

func NewManager(
	storeValue *store.SQLiteStore,
	settingsService *settings.Service,
	providers ...contracts.MangaProvider,
) *Manager {
	return NewManagerWithContext(context.Background(), storeValue, settingsService, providers...)
}

func NewManagerWithContext(
	parentCtx context.Context,
	storeValue *store.SQLiteStore,
	settingsService *settings.Service,
	providers ...contracts.MangaProvider,
) *Manager {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	st := settingsService.Get()
	maxChapter := normalizeConcurrency(st.Downloader.MaxConcurrentDownloads)

	ctx, cancel := context.WithCancel(parentCtx)
	mgr := &Manager{
		ctx:           ctx,
		cancel:        cancel,
		store:         storeValue,
		settings:      settingsService,
		providers:     make(map[string]contracts.MangaProvider),
		chapterSem:    make(chan struct{}, maxChapter),
		maxConcurrent: maxChapter,
		running:       make(map[string]*runningTask),
		stopTicker:    make(chan struct{}),
	}
	for _, p := range providers {
		if p != nil {
			mgr.providers[p.ID()] = p
		}
	}
	emptyStr := ""
	mgr.speedFormatted.Store(&emptyStr)
	mgr.wg.Add(1)
	go mgr.speedMonitorLoop()

	return mgr
}

func normalizeConcurrency(limit int) int {
	if limit <= 0 {
		return 3
	}
	if limit > 10 {
		return 10
	}
	return limit
}

func (m *Manager) applyPendingConcurrencyLocked() {
	if m.pendingConcurrency <= 0 || len(m.running) != 0 {
		return
	}
	m.chapterSem = make(chan struct{}, m.pendingConcurrency)
	m.maxConcurrent = m.pendingConcurrency
	m.pendingConcurrency = 0
}

// SetMaxConcurrentDownloads applies a new download limit. It swaps the
// semaphore immediately when idle and defers the change until the current
// queue drains otherwise, so active workers are never disrupted.
func (m *Manager) SetMaxConcurrentDownloads(limit int) {
	limit = normalizeConcurrency(limit)
	m.mu.Lock()
	defer m.mu.Unlock()
	m.maxConcurrent = limit
	if len(m.running) == 0 {
		m.chapterSem = make(chan struct{}, limit)
		m.pendingConcurrency = 0
		return
	}
	if limit == cap(m.chapterSem) {
		m.pendingConcurrency = 0
		return
	}
	m.pendingConcurrency = limit
}

// RecoverInterruptedTasks resets tasks left in a running state by an abnormal
// shutdown. Waiting-source tasks are intentionally left untouched.
func (m *Manager) RecoverInterruptedTasks() error {
	tasks, err := m.store.GetDownloadTasks()
	if err != nil {
		return err
	}
	for _, task := range tasks {
		if task.Status != contracts.DownloadStatusDownloading && task.Status != contracts.DownloadStatusPending {
			continue
		}
		if err := m.store.UpdateDownloadTaskStatus(task.ID, contracts.DownloadStatusPaused, ""); err != nil {
			return err
		}
	}
	return nil
}

func (m *Manager) GetProvider(id string) (contracts.MangaProvider, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	p, ok := m.providers[id]
	return p, ok
}

func (m *Manager) Close() {
	m.closeOnce.Do(func() {
		m.mu.Lock()
		m.onActiveTasksChanged = nil
		if m.cancel != nil {
			m.cancel()
		}
		for _, rt := range m.running {
			rt.cancel()
		}
		m.mu.Unlock()

		close(m.stopTicker)
		m.wg.Wait()
	})
}

func (m *Manager) speedMonitorLoop() {
	defer m.wg.Done()
	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-m.stopTicker:
			return
		case <-m.ctx.Done():
			return
		case <-ticker.C:
			secBytes := m.totalBytesSec.Swap(0)
			m.bytesPerSec.Store(secBytes)

			type taskSnap struct {
				id         string
				downloaded int
				totalPages int
			}
			var snapshots []taskSnap

			m.mu.RLock()
			activeCount := len(m.running)
			if activeCount > 0 {
				snapshots = make([]taskSnap, 0, activeCount)
				for _, rt := range m.running {
					if !rt.terminal.Load() {
						snapshots = append(snapshots, taskSnap{
							id:         rt.taskID,
							downloaded: int(rt.downloaded.Load()),
							totalPages: int(rt.totalPages.Load()),
						})
					}
				}
			}
			m.mu.RUnlock()

			if activeCount > 0 {
				var speedStr string
				if secBytes > 0 {
					mb := float64(secBytes) / (1024.0 * 1024.0)
					speedStr = fmt.Sprintf("%.2f MB/s", mb)
				} else {
					speedStr = "0.00 MB/s"
				}
				m.speedFormatted.Store(&speedStr)

				for _, s := range snapshots {
					if s.totalPages > 0 {
						if err := m.store.UpdateDownloadTaskProgress(s.id, s.downloaded, s.totalPages, speedStr); err != nil {
							logger.Get().Warn("Failed to update download progress for %s: %v", s.id, err)
						}
					}
				}
				m.emit(contracts.EventDownloadTasksUpdated, nil)
				m.emitProgress()
			} else {
				empty := ""
				m.speedFormatted.Store(&empty)
			}
		}
	}
}

func (m *Manager) flushTaskFinalState(rt *runningTask, taskID string, downloaded int, totalPages int, status contracts.DownloadTaskStatus, errorMsg string) {
	if rt != nil {
		rt.terminal.Store(true)
	}

	if status == contracts.DownloadStatusCompleted && totalPages > 0 {
		downloaded = totalPages
	}
	if totalPages > 0 {
		if err := m.store.UpdateDownloadTaskProgress(taskID, downloaded, totalPages, ""); err != nil {
			logger.Get().Warn("Failed to flush final download progress for %s: %v", taskID, err)
		}
	}
	if err := m.store.UpdateDownloadTaskStatus(taskID, status, errorMsg); err != nil {
		logger.Get().Warn("Failed to flush final download status for %s: %v", taskID, err)
	}
	m.emit(contracts.EventDownloadTasksUpdated, nil)
	m.emitProgress()
}

func (m *Manager) SetEmitter(fn func(eventName string, payload any)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.emitter = fn
}

func (m *Manager) SetOnActiveTasksChanged(fn func(activeCount int)) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.onActiveTasksChanged = fn
}

func (m *Manager) notifyActiveTasks() {
	m.notifyMu.Lock()
	defer m.notifyMu.Unlock()

	m.mu.RLock()
	fn := m.onActiveTasksChanged
	count := len(m.running)
	m.mu.RUnlock()

	if fn != nil {
		fn(count)
	}
}

func (m *Manager) emit(event string, payload any) {
	m.mu.RLock()
	fn := m.emitter
	m.mu.RUnlock()
	if fn != nil {
		fn(event, payload)
	}
}

func (m *Manager) GetTasks() ([]contracts.DownloadTask, error) {
	return m.store.GetDownloadTasks()
}

func (m *Manager) CreateTasks(inputs []contracts.CreateDownloadTaskInput) ([]contracts.DownloadTask, error) {
	existing, err := m.store.GetDownloadTasks()
	if err != nil {
		return nil, err
	}
	existMap := make(map[string]contracts.DownloadTask, len(existing))
	for _, t := range existing {
		existMap[t.ID] = t
	}

	now := time.Now().UTC().Format(time.RFC3339)
	var created []contracts.DownloadTask

	for _, in := range inputs {
		taskID := fmt.Sprintf("%s-%s", in.Source, in.ChapterID)
		if old, ok := existMap[taskID]; ok {
			if old.Status == contracts.DownloadStatusDownloading || old.Status == contracts.DownloadStatusPending {
				continue
			}
		}

		targetSrcID := in.TargetSourceID
		if strings.TrimSpace(targetSrcID) == "" {
			targetSrcID = m.settings.Get().Downloader.TargetSourceID
		}

		chNum := in.ChapterNumber
		if chNum <= 0 {
			if semanticNum := ExtractChapterNumber(in.ChapterTitle, -1); semanticNum >= 0 {
				chNum = semanticNum
			}
		}

		task := contracts.DownloadTask{
			ID:              taskID,
			Source:          in.Source,
			MangaID:         in.MangaID,
			MangaTitle:      in.MangaTitle,
			MangaCoverURL:   in.MangaCoverURL,
			ChapterID:       in.ChapterID,
			ChapterTitle:    in.ChapterTitle,
			ChapterNumber:   chNum,
			ChapterGroup:    in.ChapterGroup,
			TargetSourceID:  targetSrcID,
			ForceOverwrite:  in.ForceOverwrite,
			Status:          contracts.DownloadStatusPending,
			TotalPages:      0,
			DownloadedPages: 0,
			CreatedAt:       now,
			UpdatedAt:       now,
		}

		if err := m.store.SaveDownloadTask(task); err != nil {
			return nil, err
		}
		existMap[taskID] = task
		created = append(created, task)
		m.dispatchWorker(task)
	}

	m.emit(contracts.EventDownloadTasksUpdated, nil)
	m.emitProgress()
	return created, nil
}

func (m *Manager) dispatchWorker(task contracts.DownloadTask) {
	m.mu.Lock()
	if m.ctx != nil && m.ctx.Err() != nil {
		m.mu.Unlock()
		return
	}
	if _, isRunning := m.running[task.ID]; isRunning {
		m.mu.Unlock()
		return
	}
	m.applyPendingConcurrencyLocked()
	sem := m.chapterSem
	ctx, cancel := context.WithCancel(m.ctx)
	rt := &runningTask{
		taskID: task.ID,
		cancel: cancel,
		done:   make(chan struct{}),
	}
	rt.downloaded.Store(int32(task.DownloadedPages))
	rt.totalPages.Store(int32(task.TotalPages))
	m.running[task.ID] = rt
	m.wg.Add(1)
	m.mu.Unlock()
	m.notifyActiveTasks()

	go m.startWorker(ctx, rt, task, sem)
}

func (m *Manager) startWorker(ctx context.Context, rt *runningTask, task contracts.DownloadTask, sem chan struct{}) {
	defer m.wg.Done()
	defer close(rt.done)
	defer func() {
		m.mu.Lock()
		wasRunning := false
		if current, ok := m.running[task.ID]; ok && current == rt {
			delete(m.running, task.ID)
			wasRunning = true
		}
		m.applyPendingConcurrencyLocked()
		m.mu.Unlock()
		m.emit(contracts.EventDownloadTasksUpdated, nil)
		m.emitProgress()
		if wasRunning {
			m.notifyActiveTasks()
		}
	}()

	select {
	case sem <- struct{}{}:
		defer func() { <-sem }()
	case <-ctx.Done():
		m.flushTaskFinalState(rt, task.ID, int(rt.downloaded.Load()), int(rt.totalPages.Load()), contracts.DownloadStatusPaused, "")
		return
	}

	if ctx.Err() != nil {
		m.flushTaskFinalState(rt, task.ID, int(rt.downloaded.Load()), int(rt.totalPages.Load()), contracts.DownloadStatusPaused, "")
		return
	}

	if err := m.store.UpdateDownloadTaskStatus(task.ID, contracts.DownloadStatusDownloading, ""); err != nil {
		logger.Get().Warn("Failed to mark download task %s downloading: %v", task.ID, err)
	}
	m.emit(contracts.EventDownloadTasksUpdated, nil)
	m.emitProgress()

	skipped, err := m.executeDownload(ctx, rt, task)
	if err != nil {
		if ctx.Err() != nil {
			m.flushTaskFinalState(rt, task.ID, int(rt.downloaded.Load()), int(rt.totalPages.Load()), contracts.DownloadStatusPaused, "")
		} else {
			latest, found, _ := m.store.GetDownloadTask(task.ID)
			if found && latest.Status == contracts.DownloadStatusWaitingSource {
				// Keep waiting_source status
			} else {
				m.flushTaskFinalState(rt, task.ID, int(rt.downloaded.Load()), int(rt.totalPages.Load()), contracts.DownloadStatusFailed, err.Error())
			}
		}
	} else if !skipped {
		m.flushTaskFinalState(rt, task.ID, int(rt.downloaded.Load()), int(rt.totalPages.Load()), contracts.DownloadStatusCompleted, "")
		interval := m.settings.Get().Downloader.ChapterIntervalSec
		if interval > 0 && ctx.Err() == nil {
			timer := time.NewTimer(time.Duration(interval) * time.Second)
			select {
			case <-timer.C:
			case <-ctx.Done():
				timer.Stop()
			}
		}
	}
}

func (m *Manager) resolveTargetDirectory(task contracts.DownloadTask) (string, error) {
	st := m.settings.Get()
	targetSrcID := task.TargetSourceID
	if strings.TrimSpace(targetSrcID) == "" {
		targetSrcID = st.Downloader.TargetSourceID
	}

	var targetSource contracts.LibrarySource
	found := false
	for _, src := range st.LibrarySources {
		if src.ID == targetSrcID {
			targetSource = src
			found = true
			break
		}
	}
	if !found && len(st.LibrarySources) > 0 {
		targetSource = st.LibrarySources[0]
		found = true
	}

	if !found {
		base := st.Downloader.DownloadDir
		if base == "" {
			base = filepath.Join(st.LibraryRoot, "Downloads")
		}
		return base, nil
	}

	// Health check target library source accessibility (handles offline NAS or unmounted drive)
	fi, err := os.Stat(targetSource.Path)
	if err != nil {
		return "", fmt.Errorf("target library source '%s' (%s) is offline or unreachable: %w", targetSource.Name, targetSource.Path, err)
	}
	if !fi.IsDir() {
		return "", fmt.Errorf("target library source '%s' (%s) is not a directory", targetSource.Name, targetSource.Path)
	}

	if st.Downloader.DownloadSubPath != "" {
		subPath := filepath.Clean(filepath.FromSlash(st.Downloader.DownloadSubPath))
		if subPath == "." || !filepath.IsLocal(subPath) {
			return "", fmt.Errorf("invalid download subpath: %q", st.Downloader.DownloadSubPath)
		}
		return filepath.Join(targetSource.Path, subPath), nil
	}
	return targetSource.Path, nil
}

func (m *Manager) executeDownload(ctx context.Context, rt *runningTask, task contracts.DownloadTask) (bool, error) {
	st := m.settings.Get()
	downloadBaseDir, err := m.resolveTargetDirectory(task)
	if err != nil {
		if updErr := m.store.UpdateDownloadTaskStatus(task.ID, contracts.DownloadStatusWaitingSource, err.Error()); updErr != nil {
			logger.Get().Warn("Failed to mark download task %s waiting_source: %v", task.ID, updErr)
		}
		m.emit(contracts.EventDownloadTasksUpdated, nil)
		m.emitProgress()
		return false, err
	}

	safeManga := SanitizeFilename(task.MangaTitle)
	safeChapter := SanitizeFilename(task.ChapterTitle)
	safeGroup := ""
	if strings.TrimSpace(task.ChapterGroup) != "" {
		safeGroup = SanitizeFilename(task.ChapterGroup)
		if strings.EqualFold(safeGroup, "default") {
			safeGroup = ""
		}
	}

	var chapterDir string
	if safeGroup != "" {
		chapterDir = filepath.Join(downloadBaseDir, safeManga, safeGroup)
	} else {
		chapterDir = filepath.Join(downloadBaseDir, safeManga)
	}

	var finalFilePath string
	format := st.Downloader.DownloadFormat
	if format == "folder" {
		finalFilePath = filepath.Join(chapterDir, FormatChapterFilename(task.ChapterNumber, safeChapter, ""))
	} else {
		finalFilePath = filepath.Join(chapterDir, FormatChapterFilename(task.ChapterNumber, safeChapter, ".cbz"))
	}

	if !task.ForceOverwrite {
		if format == "folder" {
			if total, ok := readChapterCompleteMarker(finalFilePath); ok && hasAllChapterPages(finalFilePath, total) {
				logger.Get().Info("Skip downloading chapter %s (%s): already exists locally", task.ChapterTitle, finalFilePath)
				m.flushTaskFinalState(rt, task.ID, total, total, contracts.DownloadStatusCompleted, "")
				return true, nil
			}
		} else if fi, err := os.Stat(finalFilePath); err == nil && fi.Size() > 1024 {
			totalPages := task.TotalPages
			if totalPages <= 0 {
				totalPages = 1
			}
			logger.Get().Info("Skip downloading chapter %s (%s): already exists locally", task.ChapterTitle, finalFilePath)
			m.flushTaskFinalState(rt, task.ID, totalPages, totalPages, contracts.DownloadStatusCompleted, "")
			return true, nil
		}
	}

	provider, ok := m.GetProvider(task.Source)
	if !ok {
		return false, fmt.Errorf("unknown downloader source: %s", task.Source)
	}

	if task.ChapterID == "" && task.MangaID != "" {
		if chs, chErr := provider.GetMangaChapters(ctx, task.MangaID); chErr == nil {
			for _, ch := range chs {
				if ch.Number == task.ChapterNumber || (task.ChapterTitle != "" && ch.Title == task.ChapterTitle) {
					task.ChapterID = ch.ID
					if updErr := m.store.UpdateDownloadTaskChapterID(task.ID, ch.ID); updErr != nil {
						logger.Get().Warn("Failed to persist resolved chapter ID for %s: %v", task.ID, updErr)
					}
					break
				}
			}
		}
	}

	pageURLs, err := provider.GetChapterPages(ctx, task.MangaID, task.ChapterID)
	if err != nil {
		return false, fmt.Errorf("fetch chapter pages: %w", err)
	}

	totalPages := len(pageURLs)
	if totalPages == 0 {
		return false, fmt.Errorf("no pages found for chapter")
	}

	existingPages := make(map[int]bool)
	if format == "folder" {
		if task.ForceOverwrite {
			if err := os.RemoveAll(finalFilePath); err != nil {
				return false, fmt.Errorf("clear chapter dir: %w", err)
			}
		} else {
			existingPages = existingPageNumbers(finalFilePath, totalPages)
			if len(existingPages) >= totalPages {
				if err := writeChapterCompleteMarker(finalFilePath, totalPages); err != nil {
					return false, fmt.Errorf("write chapter completion marker: %w", err)
				}
				logger.Get().Info("Skip downloading chapter %s (%s): all pages already exist locally", task.ChapterTitle, finalFilePath)
				m.flushTaskFinalState(rt, task.ID, totalPages, totalPages, contracts.DownloadStatusCompleted, "")
				return true, nil
			}
		}
	}

	rt.totalPages.Store(int32(totalPages))
	rt.downloaded.Store(int32(len(existingPages)))
	if err := m.store.UpdateDownloadTaskProgress(task.ID, int(rt.downloaded.Load()), totalPages, ""); err != nil {
		logger.Get().Warn("Failed to save initial progress for %s: %v", task.ID, err)
	}
	m.emitProgress()

	// Build ComicInfo.xml metadata
	notesBytes, err := json.Marshal(contracts.ComicInfoNotes{
		Source:    task.Source,
		MangaID:   task.MangaID,
		ChapterID: task.ChapterID,
	})
	if err != nil {
		logger.Get().Warn("Failed to encode ComicInfo notes for %s: %v", task.ID, err)
	}
	notesStr := string(notesBytes)

	webURL := provider.ComicWebURL(task.MangaID)

	xmlMetadata, xmlErr := BuildComicInfoXML(ComicInfoOptions{
		Series:          task.MangaTitle,
		Title:           task.ChapterTitle,
		Number:          task.ChapterNumber,
		PageCount:       totalPages,
		ScanInformation: task.ChapterGroup,
		Web:             webURL,
		Notes:           notesStr,
	})
	if xmlErr != nil {
		logger.Get().Warn("Failed to build ComicInfo.xml for %s: %v", task.ID, xmlErr)
	}

	fetchImage := func(pCtx context.Context, pageIndex int, writer io.Writer) error {
		if err := pCtx.Err(); err != nil {
			return err
		}

		rawURL := pageURLs[pageIndex]
		countWriter := &countingWriter{w: writer, manager: m}

		dlErr := provider.DownloadImage(pCtx, rawURL, pageIndex, countWriter)
		if dlErr != nil {
			return dlErr
		}

		rt.downloaded.Add(1)
		return nil
	}

	if format == "folder" {
		if err := os.MkdirAll(finalFilePath, 0o755); err != nil {
			return false, fmt.Errorf("create chapter dir: %w", err)
		}
		if len(xmlMetadata) > 0 {
			if err := os.WriteFile(filepath.Join(finalFilePath, "ComicInfo.xml"), xmlMetadata, 0o644); err != nil {
				logger.Get().Warn("Failed to write ComicInfo.xml in %s: %v", finalFilePath, err)
			}
		}
		for i := 0; i < totalPages; i++ {
			if ctx.Err() != nil {
				return false, ctx.Err()
			}
			if existingPages[i+1] {
				continue
			}

			ext := DetectExtensionFromURL(pageURLs[i])
			if ext == "" {
				ext = ".webp"
			}
			imgFile := filepath.Join(finalFilePath, FormatPageFilename(i+1, ext))

			f, fErr := os.Create(imgFile)
			if fErr != nil {
				return false, fErr
			}
			dlErr := fetchImage(ctx, i, f)
			closeErr := f.Close()
			if dlErr != nil {
				_ = os.Remove(imgFile)
				return false, dlErr
			}
			if closeErr != nil {
				_ = os.Remove(imgFile)
				return false, fmt.Errorf("close page %d: %w", i+1, closeErr)
			}
		}
		if err := writeChapterCompleteMarker(finalFilePath, totalPages); err != nil {
			return false, fmt.Errorf("write chapter completion marker: %w", err)
		}
	} else {
		pageNamer := func(pageIndex int) string {
			var u string
			if pageIndex >= 0 && pageIndex < len(pageURLs) {
				u = pageURLs[pageIndex]
			}
			ext := DetectExtensionFromURL(u)
			if ext == "" {
				ext = ".webp"
			}
			return FormatPageFilename(pageIndex+1, ext)
		}
		if err := StreamSaveCBZ(ctx, finalFilePath, xmlMetadata, totalPages, fetchImage, pageNamer); err != nil {
			return false, err
		}
	}

	return false, nil
}

func readChapterCompleteMarker(chapterDir string) (int, bool) {
	data, err := os.ReadFile(filepath.Join(chapterDir, chapterCompleteMarker))
	if err != nil {
		return 0, false
	}
	totalPages, err := strconv.Atoi(strings.TrimSpace(string(data)))
	if err != nil || totalPages <= 0 {
		return 0, false
	}
	return totalPages, true
}

func writeChapterCompleteMarker(chapterDir string, totalPages int) error {
	return os.WriteFile(filepath.Join(chapterDir, chapterCompleteMarker), []byte(strconv.Itoa(totalPages)), 0o644)
}

func hasAllChapterPages(chapterDir string, totalPages int) bool {
	if totalPages <= 0 {
		return false
	}
	return len(existingPageNumbers(chapterDir, totalPages)) >= totalPages
}

func existingPageNumbers(chapterDir string, totalPages int) map[int]bool {
	pages := make(map[int]bool, totalPages)
	entries, err := os.ReadDir(chapterDir)
	if err != nil {
		return pages
	}
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		name := entry.Name()
		if recognizedImageExts[strings.ToLower(filepath.Ext(name))] == "" {
			continue
		}
		info, err := entry.Info()
		if err != nil || info.Size() <= 0 {
			continue
		}
		page, err := strconv.Atoi(strings.TrimSuffix(name, filepath.Ext(name)))
		if err != nil || page < 1 || page > totalPages {
			continue
		}
		pages[page] = true
	}
	return pages
}

type countingWriter struct {
	w       io.Writer
	manager *Manager
}

func (c *countingWriter) Write(p []byte) (n int, err error) {
	n, err = c.w.Write(p)
	if n > 0 && c.manager != nil {
		c.manager.totalBytesSec.Add(uint64(n))
	}
	return n, err
}

func (m *Manager) PauseTask(taskID string) error {
	m.mu.Lock()
	var rt *runningTask
	if r, ok := m.running[taskID]; ok {
		rt = r
		if !r.terminal.Load() {
			r.cancel()
		}
	}
	m.mu.Unlock()

	if rt != nil {
		// Wait for the running worker to stop writing and release its slot before returning.
		<-rt.done
		return nil
	}

	if err := m.store.UpdateDownloadTaskStatus(taskID, contracts.DownloadStatusPaused, ""); err != nil {
		logger.Get().Warn("Failed to mark download task %s paused: %v", taskID, err)
		return err
	}
	m.emit(contracts.EventDownloadTasksUpdated, nil)
	m.emitProgress()
	return nil
}

func (m *Manager) ResumeTask(taskID string) error {
	t, found, err := m.store.GetDownloadTask(taskID)
	if err != nil || !found {
		return fmt.Errorf("task not found: %s", taskID)
	}

	if err := m.store.UpdateDownloadTaskStatus(taskID, contracts.DownloadStatusPending, ""); err != nil {
		logger.Get().Warn("Failed to mark download task %s pending on resume: %v", taskID, err)
		return err
	}
	m.dispatchWorker(t)
	m.emit(contracts.EventDownloadTasksUpdated, nil)
	m.emitProgress()
	return nil
}

func (m *Manager) CancelTask(taskID string) error {
	if err := m.PauseTask(taskID); err != nil {
		logger.Get().Warn("Failed to pause download task %s during cancel: %v", taskID, err)
	}
	err := m.store.DeleteDownloadTask(taskID)
	m.emit(contracts.EventDownloadTasksUpdated, nil)
	m.emitProgress()
	return err
}

func (m *Manager) ClearCompletedTasks() error {
	err := m.store.ClearCompletedDownloadTasks()
	m.emit(contracts.EventDownloadTasksUpdated, nil)
	m.emitProgress()
	return err
}

func (m *Manager) ResumeWaitingTasks(sourceID string) {
	tasks, err := m.store.GetDownloadTasks()
	if err != nil {
		return
	}
	resumedAny := false
	for _, t := range tasks {
		if t.Status == contracts.DownloadStatusWaitingSource {
			if sourceID == "" || t.TargetSourceID == sourceID || t.TargetSourceID == "" {
				dir, err := m.resolveTargetDirectory(t)
				if err == nil && dir != "" {
					if updErr := m.store.UpdateDownloadTaskStatus(t.ID, contracts.DownloadStatusPending, ""); updErr != nil {
						logger.Get().Warn("Failed to resume waiting download task %s: %v", t.ID, updErr)
						continue
					}
					t.Status = contracts.DownloadStatusPending
					m.dispatchWorker(t)
					resumedAny = true
				}
			}
		}
	}
	if resumedAny {
		m.emit(contracts.EventDownloadTasksUpdated, nil)
		m.emitProgress()
	}
}

func (m *Manager) RetryTask(taskID string) error {
	t, found, err := m.store.GetDownloadTask(taskID)
	if err != nil || !found {
		return fmt.Errorf("task not found: %s", taskID)
	}

	if err := m.store.UpdateDownloadTaskStatus(taskID, contracts.DownloadStatusPending, ""); err != nil {
		logger.Get().Warn("Failed to mark download task %s pending on retry: %v", taskID, err)
		return err
	}
	t.Status = contracts.DownloadStatusPending
	m.dispatchWorker(t)
	m.emit(contracts.EventDownloadTasksUpdated, nil)
	m.emitProgress()
	return nil
}

func (m *Manager) GetProgress() contracts.DownloadProgress {
	tasks, err := m.store.GetActiveDownloadTasks()
	if err != nil {
		return contracts.DownloadProgress{}
	}
	totalTasks, err := m.store.CountDownloadTasks()
	if err != nil {
		return contracts.DownloadProgress{}
	}

	m.mu.RLock()
	runningSnaps := make(map[string]struct{ dl, tot int }, len(m.running))
	for id, rt := range m.running {
		if !rt.terminal.Load() {
			runningSnaps[id] = struct{ dl, tot int }{
				dl:  int(rt.downloaded.Load()),
				tot: int(rt.totalPages.Load()),
			}
		}
	}
	m.mu.RUnlock()

	activeCount := 0
	downloadedPages := 0
	totalPages := 0

	for _, t := range tasks {
		if t.Status == contracts.DownloadStatusDownloading || t.Status == contracts.DownloadStatusPending {
			activeCount++
			dl := t.DownloadedPages
			tot := t.TotalPages
			if snap, ok := runningSnaps[t.ID]; ok {
				if snap.dl > dl {
					dl = snap.dl
				}
				if snap.tot > tot {
					tot = snap.tot
				}
			}
			downloadedPages += dl
			totalPages += tot
		}
	}

	speedStr := ""
	if p := m.speedFormatted.Load(); p != nil {
		speedStr = *p
	}

	return contracts.DownloadProgress{
		ActiveTasks:     activeCount,
		TotalTasks:      totalTasks,
		DownloadedPages: downloadedPages,
		TotalPages:      totalPages,
		SpeedFormatted:  speedStr,
		BytesPerSec:     float64(m.bytesPerSec.Load()),
	}
}

func (m *Manager) emitProgress() {
	p := m.GetProgress()
	m.emit(contracts.EventDownloadProgress, p)
}
