package library

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/url"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sakagamijun/panelneko-reader/internal/contracts"
	"github.com/sakagamijun/panelneko-reader/internal/logger"
	"golang.org/x/sync/singleflight"
)

var libraryManifestSemaphore = make(chan struct{}, 32)

const (
	LibraryAssetPrefix        = "/library-files/"
	LibraryArchiveAssetPrefix = "/library-archive/"
	LibrarySourceAssetPrefix  = "_src/"
)

func IsLibraryAssetRequest(requestPath string) bool {
	return strings.HasPrefix(requestPath, LibraryAssetPrefix) ||
		strings.HasPrefix(requestPath, LibraryArchiveAssetPrefix) ||
		strings.HasPrefix(requestPath, LibraryThumbnailPrefix)
}

type chapterSourceKind string

const (
	chapterSourceDirectory chapterSourceKind = "directory"
	chapterSourceArchive   chapterSourceKind = "archive"
)

type mangaManifest struct {
	relativePath string
	updatedAt    time.Time
	sourceURL    string
	reader       contracts.ReaderManifest
}

type chapterSource struct {
	id          string
	title       string
	number      float64
	sourceURL   string
	completedAt string
	group       string
	notes       string
	localPath   string
	pages       []contracts.ReaderPage
	updatedAt   time.Time
}

type chapterSourceDescriptor struct {
	kind      chapterSourceKind
	path      string
	name      string
	mangaPath string
}

type chapterMetadata struct {
	id        string
	title     string
	number    float64
	sourceURL string
	group     string
	notes     string
}

type archiveEntry struct {
	file           archiveFile
	normalizedPath string
}

type archiveAssetReadCloser struct {
	entryReader io.ReadCloser
	cacheEntry  *archiveCacheEntry
}

func (r *archiveAssetReadCloser) Read(buffer []byte) (int, error) {
	return r.entryReader.Read(buffer)
}

func (r *archiveAssetReadCloser) Close() error {
	entryErr := r.entryReader.Close()
	releaseArchive(r.cacheEntry)
	return entryErr
}

var CollectionMarkers = []string{
	".collection",
	".category",
	"collection.txt",
	"_collection",
	".panelneko-collection",
}

func hasCollectionMarker(dirPath string) bool {
	for _, m := range CollectionMarkers {
		target := filepath.Join(dirPath, m)
		if info, err := os.Stat(target); err == nil && !info.IsDir() {
			return true
		}
	}
	return false
}

func getMangaModTime(mangaPath string, fallback int64) int64 {
	info, err := os.Stat(mangaPath)
	if err != nil {
		return fallback
	}
	if !info.IsDir() {
		return info.ModTime().UnixNano()
	}
	entries, err := os.ReadDir(mangaPath)
	if err != nil {
		return fallback
	}
	maxTime := info.ModTime().UnixNano()
	if maxTime < fallback {
		maxTime = fallback
	}
	for _, e := range entries {
		if ei, err := e.Info(); err == nil {
			if t := ei.ModTime().UnixNano(); t > maxTime {
				maxTime = t
			}
		}
		// Check depth-2 subdirectories (e.g. group folders containing chapter CBZs).
		if e.IsDir() && !strings.HasPrefix(e.Name(), ".") {
			subEntries, subErr := os.ReadDir(filepath.Join(mangaPath, e.Name()))
			if subErr != nil {
				continue
			}
			for _, se := range subEntries {
				if si, err := se.Info(); err == nil {
					if t := si.ModTime().UnixNano(); t > maxTime {
						maxTime = t
					}
				}
			}
		}
	}
	return maxTime
}

func ScanSource(source contracts.LibrarySource, prevItems map[string]contracts.LibraryManga, prevModTimes map[string]int64) ([]contracts.LibraryManga, map[string]int64, error) {
	return ScanSourceContext(context.Background(), source, prevItems, prevModTimes)
}

func ScanSourceContext(ctx context.Context, source contracts.LibrarySource, prevItems map[string]contracts.LibraryManga, prevModTimes map[string]int64) ([]contracts.LibraryManga, map[string]int64, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	outputRoot := source.Path
	sourceID := source.ID
	if sourceID == "" {
		sourceID = "default"
	}

	info, err := os.Stat(outputRoot)
	if err != nil {
		return nil, nil, fmt.Errorf("stat library source: %w", err)
	}
	if !info.IsDir() {
		if IsSupportedArchivePath(outputRoot) {
			modTime := info.ModTime().UnixNano()
			relPath := filepath.Base(outputRoot)
			mangaID := EncodeMangaIDWithSource(sourceID, relPath)
			if prevTime, ok := prevModTimes[relPath]; ok && prevTime == modTime {
				if prevItem, ok := prevItems[relPath]; ok {
					prevItem.SourceID = sourceID
					prevItem.IsAvailable = true
					return []contracts.LibraryManga{prevItem}, map[string]int64{mangaID: modTime}, nil
				}
			}

			parentDir := filepath.Dir(outputRoot)
			manifest, err := loadMangaManifestWithSourceContext(ctx, parentDir, sourceID, outputRoot, relPath)
			if err != nil {
				return nil, nil, fmt.Errorf("load archive source: %w", err)
			}
			if len(manifest.reader.Chapters) == 0 {
				return nil, nil, fmt.Errorf("no chapters in archive: %s", outputRoot)
			}
			item := contracts.LibraryManga{
				ID:            manifest.reader.MangaID,
				SourceID:      sourceID,
				Title:         manifest.reader.Title,
				SourceURL:     manifest.sourceURL,
				RelativePath:  relPath,
				ParentPath:    "",
				IsCollection:  false,
				MangaCount:    0,
				CoverImageURL: BuildThumbnailURL(manifest.reader.CoverImageURL),
				ChapterCount:  len(manifest.reader.Chapters),
				PageCount:     manifest.reader.TotalPages,
				LastUpdated:   manifest.updatedAt.UTC().Format(time.RFC3339),
				IsAvailable:   true,
			}
			return []contracts.LibraryManga{item}, map[string]int64{item.ID: modTime}, nil
		}
		return nil, nil, fmt.Errorf("library source path is not a directory: %s", outputRoot)
	}

	entries, err := os.ReadDir(outputRoot)
	if err != nil {
		return nil, nil, fmt.Errorf("read library root: %w", err)
	}

	newModTimes := make(map[string]int64)

	var candidates []os.DirEntry
	for _, entry := range entries {
		if entry.IsDir() || IsSupportedArchivePath(entry.Name()) {
			candidates = append(candidates, entry)
		}
	}

	var items []contracts.LibraryManga
	var mu sync.Mutex
	var firstErr error
	var errOnce sync.Once

	workerCount := min(len(candidates), 8)
	if workerCount == 0 {
		return items, newModTimes, nil
	}

	jobs := make(chan os.DirEntry)
	var wg sync.WaitGroup
	for range workerCount {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for entry := range jobs {
				if ctx.Err() != nil {
					return
				}
				entryPath := filepath.Join(outputRoot, entry.Name())

				info, err := entry.Info()
				if err != nil {
					logger.Get().Warn("Skipping library entry %s: %v", entry.Name(), err)
					errOnce.Do(func() { firstErr = err })
					continue
				}

				if hasCollectionMarker(entryPath) {
					subEntries, err := os.ReadDir(entryPath)
					if err != nil {
						logger.Get().Warn("Skipping collection %s: %v", entry.Name(), err)
						errOnce.Do(func() { firstErr = err })
						continue
					}

					collRelativePath := filepath.ToSlash(entry.Name())

					// Compute the aggregate mod time for the entire collection.
					var collModTimeMax int64 = info.ModTime().UnixNano()
					for _, subEntry := range subEntries {
						if !subEntry.IsDir() && !IsSupportedArchivePath(subEntry.Name()) {
							continue
						}
						subPath := filepath.Join(entryPath, subEntry.Name())
						subInfo, err := subEntry.Info()
						if err != nil {
							continue
						}
						subModTime := getMangaModTime(subPath, subInfo.ModTime().UnixNano())
						if subModTime > collModTimeMax {
							collModTimeMax = subModTime
						}
					}

					// Collection-level cache: if the aggregate mod time is unchanged,
					// reuse all previously cached items for this collection.
					if prevTime, ok := prevModTimes[collRelativePath]; ok && prevTime == collModTimeMax {
						if prevColl, ok := prevItems[collRelativePath]; ok && prevColl.IsCollection {
							mu.Lock()
							prevColl.SourceID = sourceID
							prevColl.IsAvailable = true
							items = append(items, prevColl)
							newModTimes[prevColl.ID] = collModTimeMax
							for _, prev := range prevItems {
								if prev.ParentPath == collRelativePath {
									prev.SourceID = sourceID
									prev.IsAvailable = true
									items = append(items, prev)
									newModTimes[prev.ID] = prevModTimes[prev.RelativePath]
								}
							}
							mu.Unlock()
							continue
						}
					}

					var collItems []contracts.LibraryManga
					var collModTimes = make(map[string]int64)

					for _, subEntry := range subEntries {
						if ctx.Err() != nil {
							return
						}
						if !subEntry.IsDir() && !IsSupportedArchivePath(subEntry.Name()) {
							continue
						}
						subPath := filepath.Join(entryPath, subEntry.Name())
						subRelPath := filepath.ToSlash(filepath.Join(entry.Name(), subEntry.Name()))
						subInfo, err := subEntry.Info()
						if err != nil {
							continue
						}
						subModTime := getMangaModTime(subPath, subInfo.ModTime().UnixNano())

						if prevTime, ok := prevModTimes[subRelPath]; ok && prevTime == subModTime {
							if prevItem, ok := prevItems[subRelPath]; ok {
								prevItem.SourceID = sourceID
								prevItem.IsAvailable = true
								collItems = append(collItems, prevItem)
								collModTimes[prevItem.ID] = subModTime
								continue
							}
						}

						manifest, err := loadMangaManifestWithSourceContext(ctx, outputRoot, sourceID, subPath, subRelPath)
						if err != nil {
							logger.Get().Warn("Skipping library entry %s: %v", subRelPath, err)
							continue
						}
						if len(manifest.reader.Chapters) == 0 {
							continue
						}

						subItem := contracts.LibraryManga{
							ID:            manifest.reader.MangaID,
							SourceID:      sourceID,
							Title:         manifest.reader.Title,
							SourceURL:     manifest.sourceURL,
							RelativePath:  manifest.relativePath,
							ParentPath:    filepath.ToSlash(entry.Name()),
							IsCollection:  false,
							MangaCount:    0,
							CoverImageURL: BuildThumbnailURL(manifest.reader.CoverImageURL),
							ChapterCount:  len(manifest.reader.Chapters),
							PageCount:     manifest.reader.TotalPages,
							LastUpdated:   manifest.updatedAt.UTC().Format(time.RFC3339),
							IsAvailable:   true,
						}

						collItems = append(collItems, subItem)
						collModTimes[subItem.ID] = subModTime
					}

					if len(collItems) > 0 {
						sort.SliceStable(collItems, func(i, j int) bool {
							return naturalLess(collItems[i].Title, collItems[j].Title)
						})

						totalChapters := 0
						totalPages := 0
						latestUpdate := time.Unix(0, collModTimeMax).UTC()
						coverURL := collItems[0].CoverImageURL

						for _, child := range collItems {
							totalChapters += child.ChapterCount
							totalPages += child.PageCount
							if t, err := time.Parse(time.RFC3339, child.LastUpdated); err == nil && t.After(latestUpdate) {
								latestUpdate = t
							}
						}

						collItem := contracts.LibraryManga{
							ID:            EncodeMangaIDWithSource(sourceID, collRelativePath),
							SourceID:      sourceID,
							Title:         entry.Name(),
							SourceURL:     "",
							RelativePath:  collRelativePath,
							ParentPath:    "",
							IsCollection:  true,
							MangaCount:    len(collItems),
							CoverImageURL: coverURL,
							ChapterCount:  totalChapters,
							PageCount:     totalPages,
							LastUpdated:   latestUpdate.Format(time.RFC3339),
							IsAvailable:   true,
						}

						mu.Lock()
						items = append(items, collItem)
						newModTimes[collItem.ID] = collModTimeMax
						for _, ci := range collItems {
							items = append(items, ci)
							newModTimes[ci.ID] = collModTimes[ci.ID]
						}
						mu.Unlock()
					}
					continue
				}

				modTime := getMangaModTime(entryPath, info.ModTime().UnixNano())
				relPath := filepath.ToSlash(entry.Name())

				if prevTime, ok := prevModTimes[relPath]; ok && prevTime == modTime {
					if prevItem, ok := prevItems[relPath]; ok && !prevItem.IsCollection {
						mu.Lock()
						prevItem.SourceID = sourceID
						prevItem.IsAvailable = true
						items = append(items, prevItem)
						newModTimes[prevItem.ID] = modTime
						mu.Unlock()
						continue
					}
				}

				manifest, err := loadMangaManifestWithSourceContext(ctx, outputRoot, sourceID, entryPath, relPath)
				if err != nil {
					logger.Get().Warn("Skipping library entry %s: %v", relPath, err)
					errOnce.Do(func() { firstErr = err })
					continue
				}
				if len(manifest.reader.Chapters) == 0 {
					continue
				}

				item := contracts.LibraryManga{
					ID:            manifest.reader.MangaID,
					SourceID:      sourceID,
					Title:         manifest.reader.Title,
					SourceURL:     manifest.sourceURL,
					RelativePath:  manifest.relativePath,
					ParentPath:    "",
					IsCollection:  false,
					MangaCount:    0,
					CoverImageURL: BuildThumbnailURL(manifest.reader.CoverImageURL),
					ChapterCount:  len(manifest.reader.Chapters),
					PageCount:     manifest.reader.TotalPages,
					LastUpdated:   manifest.updatedAt.UTC().Format(time.RFC3339),
					IsAvailable:   true,
				}

				mu.Lock()
				items = append(items, item)
				newModTimes[item.ID] = modTime
				mu.Unlock()
			}
		}()
	}

dispatchLoop:
	for _, entry := range candidates {
		select {
		case jobs <- entry:
		case <-ctx.Done():
			break dispatchLoop
		}
	}
	close(jobs)
	wg.Wait()
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	if len(items) == 0 && firstErr != nil {
		return nil, nil, firstErr
	}

	return items, newModTimes, nil
}

type SourceScanResult struct {
	Source      contracts.LibrarySource
	Items       []contracts.LibraryManga
	NewModTimes map[string]int64
	Err         error
}

func ScanAllSources(
	sources []contracts.LibrarySource,
	prevItemsBySource map[string]map[string]contracts.LibraryManga,
	prevModTimesBySource map[string]map[string]int64,
) []SourceScanResult {
	return ScanAllSourcesContext(context.Background(), sources, prevItemsBySource, prevModTimesBySource)
}

func ScanAllSourcesContext(
	ctx context.Context,
	sources []contracts.LibrarySource,
	prevItemsBySource map[string]map[string]contracts.LibraryManga,
	prevModTimesBySource map[string]map[string]int64,
) []SourceScanResult {
	if ctx == nil {
		ctx = context.Background()
	}
	results := make([]SourceScanResult, len(sources))
	var wg sync.WaitGroup
	sem := make(chan struct{}, 4)

	for i, src := range sources {
		if ctx.Err() != nil {
			break
		}
		wg.Add(1)
		go func(idx int, source contracts.LibrarySource) {
			defer wg.Done()
			if ctx.Err() != nil {
				return
			}

			if !source.Enabled {
				source.Status = contracts.SourceStatusDisabled
				results[idx] = SourceScanResult{
					Source: source,
				}
				return
			}

			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				return
			}
			defer func() { <-sem }()

			sourcePrevItems := prevItemsBySource[source.ID]
			sourcePrevModTimes := prevModTimesBySource[source.ID]

			items, newModTimes, err := ScanSourceContext(ctx, source, sourcePrevItems, sourcePrevModTimes)
			if err != nil {
				source.Status = contracts.SourceStatusOffline
				source.ErrorMessage = err.Error()
				results[idx] = SourceScanResult{
					Source: source,
					Err:    err,
				}
				return
			}

			source.Status = contracts.SourceStatusOnline
			source.ErrorMessage = ""
			source.MangaCount = len(items)
			source.LastScanned = time.Now().UTC().Format(time.RFC3339)

			results[idx] = SourceScanResult{
				Source:      source,
				Items:       items,
				NewModTimes: newModTimes,
			}
		}(i, src)
	}

	wg.Wait()
	if ctx.Err() != nil {
		return nil
	}
	return results
}

func loadManifestFromFallbackSources(sources []contracts.LibrarySource, excludeSourceID string, relativePath string) (contracts.ReaderManifest, bool) {
	for i := range sources {
		if !sources[i].Enabled || (excludeSourceID != "" && sources[i].ID == excludeSourceID) {
			continue
		}
		var candDir string
		var rootPath string
		sInfo, sErr := os.Stat(sources[i].Path)
		if sErr == nil && !sInfo.IsDir() && IsSupportedArchivePath(sources[i].Path) {
			if filepath.Base(sources[i].Path) == filepath.Clean(relativePath) {
				candDir = sources[i].Path
				rootPath = filepath.Dir(sources[i].Path)
			}
		} else if dir, cErr := resolveWithinRoot(sources[i].Path, relativePath); cErr == nil {
			candDir = dir
			rootPath = sources[i].Path
		}
		if candDir != "" {
			if manifest, mErr := loadMangaManifestWithSourceContext(context.Background(), rootPath, sources[i].ID, candDir, relativePath); mErr == nil && len(manifest.reader.Chapters) > 0 {
				return manifest.reader, true
			}
		}
	}
	return contracts.ReaderManifest{}, false
}

func resolveDirectoryFromFallbackSources(sources []contracts.LibrarySource, excludeSourceID string, relativePath string) (string, bool) {
	for i := range sources {
		if !sources[i].Enabled || (excludeSourceID != "" && sources[i].ID == excludeSourceID) {
			continue
		}
		if cand, cErr := resolveWithinRoot(sources[i].Path, relativePath); cErr == nil {
			if candInfo, statErr := os.Stat(cand); statErr == nil {
				if !candInfo.IsDir() {
					return filepath.Dir(cand), true
				}
				return cand, true
			}
		}
	}
	return "", false
}

func GetReaderManifestWithSources(sources []contracts.LibrarySource, mangaID string) (contracts.ReaderManifest, error) {
	sourceID, relativePath, err := DecodeMangaIDWithSource(mangaID)
	if err != nil {
		return contracts.ReaderManifest{}, err
	}

	var matchedSource *contracts.LibrarySource
	for i := range sources {
		if sources[i].ID == sourceID {
			matchedSource = &sources[i]
			break
		}
	}
	if matchedSource == nil {
		if (sourceID == "default" || sourceID == "") && len(sources) > 0 {
			matchedSource = &sources[0]
		} else {
			if manifest, ok := loadManifestFromFallbackSources(sources, "", relativePath); ok {
				return manifest, nil
			}
			return contracts.ReaderManifest{}, fmt.Errorf("library source %q not found", sourceID)
		}
	}

	if !matchedSource.Enabled {
		if manifest, ok := loadManifestFromFallbackSources(sources, matchedSource.ID, relativePath); ok {
			return manifest, nil
		}
		return contracts.ReaderManifest{}, fmt.Errorf("library source %q is disabled", matchedSource.Name)
	}

	var primaryErr error
	var candDir string
	var rootPath string
	srcInfo, sErr := os.Stat(matchedSource.Path)
	if sErr == nil && !srcInfo.IsDir() && IsSupportedArchivePath(matchedSource.Path) {
		candDir = matchedSource.Path
		rootPath = filepath.Dir(matchedSource.Path)
	} else if dir, err := resolveWithinRoot(matchedSource.Path, relativePath); err == nil {
		candDir = dir
		rootPath = matchedSource.Path
	} else {
		primaryErr = err
	}

	if candDir != "" {
		manifest, mErr := loadMangaManifestWithSourceContext(context.Background(), rootPath, matchedSource.ID, candDir, relativePath)
		if mErr == nil {
			return manifest.reader, nil
		}
		primaryErr = mErr
	}

	if len(sources) > 1 {
		if manifest, ok := loadManifestFromFallbackSources(sources, matchedSource.ID, relativePath); ok {
			return manifest, nil
		}
	}
	return contracts.ReaderManifest{}, primaryErr
}

func ResolveDirectoryPathWithSources(sources []contracts.LibrarySource, mangaID string) (string, error) {
	sourceID, relativePath, err := DecodeMangaIDWithSource(mangaID)
	if err != nil {
		relativePath = filepath.FromSlash(mangaID)
		sourceID = "default"
	}

	var matchedSource *contracts.LibrarySource
	for i := range sources {
		if sources[i].ID == sourceID {
			matchedSource = &sources[i]
			break
		}
	}
	if matchedSource == nil {
		if (sourceID == "default" || sourceID == "") && len(sources) > 0 {
			matchedSource = &sources[0]
		} else {
			if dir, ok := resolveDirectoryFromFallbackSources(sources, "", relativePath); ok {
				return dir, nil
			}
			return "", fmt.Errorf("library source %q not found", sourceID)
		}
	}

	if fi, sErr := os.Stat(matchedSource.Path); sErr == nil && !fi.IsDir() && IsSupportedArchivePath(matchedSource.Path) {
		return matchedSource.Path, nil
	}

	targetPath, err := resolveWithinRoot(matchedSource.Path, relativePath)
	if err == nil {
		if info, statErr := os.Stat(targetPath); statErr == nil {
			if !info.IsDir() {
				return filepath.Dir(targetPath), nil
			}
			return targetPath, nil
		}
	}

	// Fallback across other enabled sources if primary source path failed or is inaccessible
	if dir, ok := resolveDirectoryFromFallbackSources(sources, matchedSource.ID, relativePath); ok {
		return dir, nil
	}

	if err != nil {
		return "", err
	}
	return "", fmt.Errorf("manga directory not found: %s", relativePath)
}

func ToggleCollectionMarkerWithSources(sources []contracts.LibrarySource, mangaID string) (bool, error) {
	sourceID, relativePath, err := DecodeMangaIDWithSource(mangaID)
	if err != nil {
		relativePath = filepath.FromSlash(mangaID)
		sourceID = "default"
	}

	var matchedSource *contracts.LibrarySource
	for i := range sources {
		if sources[i].ID == sourceID {
			matchedSource = &sources[i]
			break
		}
	}
	if matchedSource == nil {
		if len(sources) > 0 {
			matchedSource = &sources[0]
		} else {
			return false, fmt.Errorf("library source %q not found", sourceID)
		}
	}

	if matchedSource.ReadOnly {
		return false, fmt.Errorf("library source %q is read-only", matchedSource.Name)
	}

	targetPath, err := resolveWithinRoot(matchedSource.Path, relativePath)
	if err != nil {
		return false, err
	}

	relSlash := filepath.ToSlash(filepath.Clean(relativePath))
	if strings.Contains(relSlash, "/") {
		return false, fmt.Errorf("nested collections are not supported")
	}

	info, err := os.Stat(targetPath)
	if err != nil {
		return false, fmt.Errorf("stat manga directory: %w", err)
	}

	if !info.IsDir() {
		return false, fmt.Errorf("only directories can be set as collections")
	}

	if hasCollectionMarker(targetPath) {
		for _, m := range CollectionMarkers {
			target := filepath.Join(targetPath, m)
			if stat, err := os.Stat(target); err == nil && !stat.IsDir() {
				if err := os.Remove(target); err != nil {
					return false, fmt.Errorf("remove collection marker %s: %w", m, err)
				}
			}
		}
		return false, nil
	}

	markerPath := filepath.Join(targetPath, ".collection")
	if err := os.WriteFile(markerPath, []byte{}, 0644); err != nil {
		return false, fmt.Errorf("create collection marker: %w", err)
	}

	return true, nil
}

func OpenDirectoryInFileManager(dirPath string) error {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		cmd = exec.Command("open", dirPath)
	case "windows":
		cmd = exec.Command("explorer", dirPath)
	default:
		cmd = exec.Command("xdg-open", dirPath)
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	go func() {
		_ = cmd.Wait()
	}()
	return nil
}

var FileOpener = OpenDirectoryInFileManager

func isSingleArchiveRoot(root string) bool {
	if !IsSupportedArchivePath(root) {
		return false
	}
	info, err := os.Stat(root)
	return err == nil && !info.IsDir()
}

func resolveArchivePathForRoot(root string, archiveRelativePath string) (string, error) {
	if isSingleArchiveRoot(root) {
		cleanRel := filepath.Clean(filepath.FromSlash(archiveRelativePath))
		if cleanRel == filepath.Base(root) {
			return root, nil
		}
		return "", fmt.Errorf("archive path %q does not match single archive source", archiveRelativePath)
	}
	return resolveWithinRoot(root, filepath.FromSlash(archiveRelativePath))
}

func ResolveMultiSourceAssetPath(sourcesMap map[string]string, defaultRoot string, requestPath string) (string, error) {
	if !strings.HasPrefix(requestPath, LibraryAssetPrefix) {
		return "", fmt.Errorf("unsupported asset path: %s", requestPath)
	}

	trimmed := strings.TrimPrefix(requestPath, LibraryAssetPrefix)
	if trimmed == "" {
		return "", fmt.Errorf("empty asset path")
	}

	root := defaultRoot
	relativeURLPath := trimmed

	if strings.HasPrefix(trimmed, LibrarySourceAssetPrefix) {
		afterPrefix := strings.TrimPrefix(trimmed, LibrarySourceAssetPrefix)
		parts := strings.SplitN(afterPrefix, "/", 2)
		if len(parts) == 2 {
			srcID, err := url.PathUnescape(parts[0])
			if err == nil {
				relativeURLPath = parts[1]
				if r, ok := sourcesMap[srcID]; ok && r != "" {
					root = r
				}
			}
		}
	}

	decodedPath, err := url.PathUnescape(relativeURLPath)
	if err != nil {
		return "", fmt.Errorf("decode asset path: %w", err)
	}

	var targetPath string
	if !isSingleArchiveRoot(root) {
		targetPath, err = resolveWithinRoot(root, filepath.FromSlash(decodedPath))
		if err == nil && isSupportedImagePath(targetPath) {
			if info, statErr := os.Stat(targetPath); statErr == nil && !info.IsDir() {
				return targetPath, nil
			}
		}
	} else {
		err = fmt.Errorf("single archive source does not serve loose files")
	}

	// Fallback across other directory sources in sourcesMap if primary root does not contain the file
	for _, srcPath := range sourcesMap {
		if srcPath == root || srcPath == "" || isSingleArchiveRoot(srcPath) {
			continue
		}
		if cand, cErr := resolveWithinRoot(srcPath, filepath.FromSlash(decodedPath)); cErr == nil && isSupportedImagePath(cand) {
			if info, statErr := os.Stat(cand); statErr == nil && !info.IsDir() {
				return cand, nil
			}
		}
	}

	if err != nil {
		return "", err
	}

	if !isSupportedImagePath(targetPath) {
		return "", fmt.Errorf("unsupported asset extension: %s", targetPath)
	}

	info, err := os.Stat(targetPath)
	if err != nil {
		return "", fmt.Errorf("stat asset path: %w", err)
	}
	if info.IsDir() {
		return "", fmt.Errorf("asset path is a directory")
	}

	return targetPath, nil
}

func OpenMultiSourceArchiveAsset(sourcesMap map[string]string, defaultRoot string, requestPath string) (io.ReadCloser, string, int64, error) {
	archivePath, entryPath, err := resolveMultiSourceArchiveAssetRequest(sourcesMap, defaultRoot, requestPath)
	if err != nil {
		return nil, "", -1, err
	}

	info, err := os.Stat(archivePath)
	if err != nil {
		return nil, "", -1, err
	}
	if info.IsDir() {
		return nil, "", -1, fmt.Errorf("archive path is a directory")
	}

	return openArchiveAssetResolved(archivePath, entryPath)
}

func openArchiveAssetResolved(archivePath string, entryPath string) (io.ReadCloser, string, int64, error) {
	cacheEntry, err := acquireArchive(archivePath)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, "", -1, &os.PathError{
				Op:   "open archive",
				Path: archivePath,
				Err:  os.ErrNotExist,
			}
		}
		return nil, "", -1, fmt.Errorf("open archive: %w", err)
	}

	entry, err := findArchiveImageEntryFromCache(cacheEntry, entryPath)
	if err != nil {
		releaseArchive(cacheEntry)
		return nil, "", -1, err
	}

	entryReader, err := entry.file.Open()
	if err != nil {
		releaseArchive(cacheEntry)
		return nil, "", -1, fmt.Errorf("open archive entry: %w", err)
	}

	size := entry.file.Size()

	contentType := contentTypeForImagePath(entry.normalizedPath)
	return &archiveAssetReadCloser{
		entryReader: entryReader,
		cacheEntry:  cacheEntry,
	}, contentType, size, nil
}

func ArchiveAssetURLForSource(outputRoot string, sourceID string, archivePath string, entryPath string) (string, error) {
	relativeArchivePath, err := relativePathWithinRoot(outputRoot, archivePath)
	if err != nil {
		return "", err
	}

	normalizedEntryPath, err := normalizeArchiveEntryPath(entryPath)
	if err != nil {
		return "", err
	}

	if shouldIgnoreArchiveEntry(normalizedEntryPath) {
		return "", fmt.Errorf("unsupported archive entry: %s", normalizedEntryPath)
	}
	if !isSupportedImagePath(normalizedEntryPath) {
		return "", fmt.Errorf("unsupported archive entry extension: %s", normalizedEntryPath)
	}

	if sourceID != "" && sourceID != "default" {
		return LibraryArchiveAssetPrefix +
			LibrarySourceAssetPrefix +
			url.PathEscape(sourceID) +
			"/" +
			encodePathToken(relativeArchivePath) +
			"/" +
			encodePathToken(normalizedEntryPath), nil
	}

	return LibraryArchiveAssetPrefix +
		encodePathToken(relativeArchivePath) +
		"/" +
		encodePathToken(normalizedEntryPath), nil
}

func loadMangaManifestWithSourceContext(ctx context.Context, outputRoot string, sourceID string, mangaPath string, relativePath string) (mangaManifest, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return mangaManifest{}, err
	}
	info, err := os.Stat(mangaPath)
	if err != nil {
		return mangaManifest{}, fmt.Errorf("stat manga path: %w", err)
	}

	var descriptors []chapterSourceDescriptor
	title := filepath.Base(mangaPath)

	if !info.IsDir() {
		if IsSupportedArchivePath(mangaPath) {
			title = strings.TrimSuffix(title, filepath.Ext(title))
			descriptors = append(descriptors, chapterSourceDescriptor{
				kind: chapterSourceArchive,
				path: mangaPath,
				name: title,
			})
		} else {
			return mangaManifest{}, fmt.Errorf("unsupported manga file: %s", mangaPath)
		}
	} else {
		chapterEntries, err := os.ReadDir(mangaPath)
		if err != nil {
			return mangaManifest{}, fmt.Errorf("read manga directory: %w", err)
		}

		for _, entry := range chapterEntries {
			switch {
			case entry.IsDir():
				resolved, err := resolveChapterDescriptors(filepath.Join(mangaPath, entry.Name()))
				if err != nil {
					return mangaManifest{}, fmt.Errorf("resolve chapters in %s: %w", entry.Name(), err)
				}
				descriptors = append(descriptors, resolved...)
			case IsSupportedArchivePath(entry.Name()):
				descriptors = append(descriptors, chapterSourceDescriptor{
					kind: chapterSourceArchive,
					path: filepath.Join(mangaPath, entry.Name()),
					name: entry.Name(),
				})
			}
		}

		if len(descriptors) == 0 {
			if hasImages, _ := dirHasImages(mangaPath); hasImages {
				descriptors = append(descriptors, chapterSourceDescriptor{
					kind:      chapterSourceDirectory,
					path:      mangaPath,
					name:      title,
					mangaPath: mangaPath,
				})
			}
		}
	}

	for i := range descriptors {
		descriptors[i].mangaPath = mangaPath
	}

	chapters := make([]chapterSource, 0, len(descriptors))
	var (
		totalPages int
		updatedAt  time.Time
		sourceURL  string
	)

	var mu sync.Mutex
	var firstErr error
	var errOnce sync.Once

	if len(descriptors) > 0 {
		workerCount := min(len(descriptors), 8)
		jobs := make(chan chapterSourceDescriptor)
		var wg sync.WaitGroup

		for range workerCount {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for descriptor := range jobs {
					select {
					case libraryManifestSemaphore <- struct{}{}:
					case <-ctx.Done():
						return
					}
					source, loadErr := loadChapterSource(outputRoot, sourceID, descriptor)
					<-libraryManifestSemaphore

					if loadErr != nil {
						errOnce.Do(func() { firstErr = loadErr })
						continue
					}
					if len(source.pages) == 0 {
						continue
					}

					mu.Lock()
					if source.updatedAt.After(updatedAt) {
						updatedAt = source.updatedAt
					}
					if sourceURL == "" && source.sourceURL != "" {
						sourceURL = source.sourceURL
					}
					totalPages += len(source.pages)
					chapters = append(chapters, source)
					mu.Unlock()
				}
			}()
		}

	chapterDispatch:
		for _, descriptor := range descriptors {
			select {
			case jobs <- descriptor:
			case <-ctx.Done():
				break chapterDispatch
			}
		}
		close(jobs)
		wg.Wait()
	}

	if err := ctx.Err(); err != nil {
		return mangaManifest{}, err
	}
	if firstErr != nil {
		return mangaManifest{}, firstErr
	}

	sort.SliceStable(chapters, func(i, j int) bool {
		return chapterLess(chapters[i], chapters[j])
	})

	readerChapters := make([]contracts.ReaderChapter, 0, len(chapters))
	startPage := 0
	coverImageURL := ""
	for _, source := range chapters {
		readerChapter := contracts.ReaderChapter{
			ID:          source.id,
			Title:       source.title,
			Number:      source.number,
			StartPage:   startPage,
			PageCount:   len(source.pages),
			Pages:       source.pages,
			LocalPath:   source.localPath,
			CompletedAt: source.completedAt,
			Group:       source.group,
			Notes:       source.notes,
		}
		if coverImageURL == "" && len(source.pages) > 0 {
			coverImageURL = source.pages[0].SourceURL
		}
		readerChapters = append(readerChapters, readerChapter)
		startPage += len(source.pages)
	}

	return mangaManifest{
		relativePath: filepath.ToSlash(relativePath),
		updatedAt:    updatedAt,
		sourceURL:    sourceURL,
		reader: contracts.ReaderManifest{
			MangaID:       EncodeMangaIDWithSource(sourceID, relativePath),
			Title:         title,
			CoverImageURL: coverImageURL,
			TotalPages:    totalPages,
			Chapters:      readerChapters,
		},
	}, nil
}

func loadChapterSource(outputRoot string, sourceID string, descriptor chapterSourceDescriptor) (chapterSource, error) {
	switch descriptor.kind {
	case chapterSourceDirectory:
		return loadDirectoryChapterSource(outputRoot, sourceID, descriptor)
	case chapterSourceArchive:
		return loadArchiveChapterSource(outputRoot, sourceID, descriptor)
	default:
		return chapterSource{}, fmt.Errorf("unsupported chapter source type: %s", descriptor.kind)
	}
}

func loadDirectoryChapterSource(outputRoot string, sourceID string, descriptor chapterSourceDescriptor) (chapterSource, error) {
	chapterDir := descriptor.path
	info, hasInfo := readComicInfoFromDir(chapterDir)

	baseName := filepath.Base(chapterDir)
	metadata := resolveChapterMetadata(baseName, info, hasInfo)
	if descriptor.mangaPath != "" {
		if relToManga, err := filepath.Rel(descriptor.mangaPath, chapterDir); err == nil && relToManga != "." {
			metadata.id = filepath.ToSlash(relToManga)
		}
	} else if relToRoot, err := relativePathWithinRoot(outputRoot, chapterDir); err == nil {
		parts := strings.SplitN(relToRoot, "/", 2)
		if len(parts) == 2 {
			metadata.id = parts[1]
		}
	}
	pages, err := readDirectoryPages(outputRoot, sourceID, chapterDir, metadata)
	if err != nil {
		return chapterSource{}, err
	}

	stat, err := os.Stat(chapterDir)
	if err != nil {
		return chapterSource{}, fmt.Errorf("stat chapter directory: %w", err)
	}

	return chapterSource{
		id:        metadata.id,
		title:     metadata.title,
		number:    metadata.number,
		sourceURL: metadata.sourceURL,
		group:     metadata.group,
		notes:     metadata.notes,
		localPath: chapterDir,
		pages:     pages,
		updatedAt: stat.ModTime(),
	}, nil
}

func loadArchiveChapterSource(outputRoot string, sourceID string, descriptor chapterSourceDescriptor) (chapterSource, error) {
	archivePath := descriptor.path
	cacheEntry, err := acquireArchive(archivePath)
	if err != nil {
		return chapterSource{}, fmt.Errorf("open chapter archive: %w", err)
	}
	defer releaseArchive(cacheEntry)
	files := cacheEntry.handle.Files()

	info, hasInfo := readComicInfoFromArchive(files)
	baseName := strings.TrimSuffix(filepath.Base(archivePath), filepath.Ext(archivePath))
	metadata := resolveChapterMetadata(baseName, info, hasInfo)
	if descriptor.mangaPath != "" {
		if relToManga, err := filepath.Rel(descriptor.mangaPath, archivePath); err == nil && relToManga != "." {
			metadata.id = strings.TrimSuffix(filepath.ToSlash(relToManga), filepath.Ext(relToManga))
		}
	} else if relToRoot, err := relativePathWithinRoot(outputRoot, archivePath); err == nil {
		parts := strings.SplitN(relToRoot, "/", 2)
		if len(parts) == 2 {
			metadata.id = strings.TrimSuffix(parts[1], filepath.Ext(parts[1]))
		}
	}
	pages, err := readArchivePages(outputRoot, sourceID, archivePath, files, metadata)
	if err != nil {
		return chapterSource{}, err
	}

	stat, err := os.Stat(archivePath)
	if err != nil {
		return chapterSource{}, fmt.Errorf("stat chapter archive: %w", err)
	}

	return chapterSource{
		id:        metadata.id,
		title:     metadata.title,
		number:    metadata.number,
		sourceURL: metadata.sourceURL,
		group:     metadata.group,
		notes:     metadata.notes,
		localPath: archivePath,
		pages:     pages,
		updatedAt: stat.ModTime(),
	}, nil
}

// ── Archive Cache ────────────────────────────────────────────────────────────

type archiveCacheEntry struct {
	path     string
	handle   archiveHandle
	indexMap map[string]archiveFile
	refs     int
	lastUse  time.Time
	modTime  time.Time
}

var (
	acMutex   sync.Mutex
	acEntries = make(map[string]*archiveCacheEntry)
	acFlight  singleflight.Group
)

func evictIdleArchiveLocked(maxKeep int) {
	for len(acEntries) > maxKeep {
		var oldestPath string
		var oldestTime time.Time
		for p, e := range acEntries {
			if e.refs == 0 {
				if oldestPath == "" || e.lastUse.Before(oldestTime) {
					oldestPath = p
					oldestTime = e.lastUse
				}
			}
		}
		if oldestPath == "" {
			break
		}
		_ = acEntries[oldestPath].handle.Close()
		delete(acEntries, oldestPath)
	}
}

// EvictArchive removes an archive from the handle cache and closes it once idle.
// Call before overwriting an archive on disk (prevents Windows sharing violations).
func EvictArchive(archivePath string) {
	cleanPath := filepath.Clean(archivePath)
	acMutex.Lock()
	defer acMutex.Unlock()
	for p, entry := range acEntries {
		if filepath.Clean(p) == cleanPath {
			if entry.refs == 0 {
				_ = entry.handle.Close()
			}
			delete(acEntries, p)
		}
	}
}

// CloseArchiveCache evicts all cached archive handles and closes any idle ones.
func CloseArchiveCache() {
	acMutex.Lock()
	defer acMutex.Unlock()
	for p, entry := range acEntries {
		if entry.refs == 0 {
			_ = entry.handle.Close()
		}
		delete(acEntries, p)
	}
}

func acquireArchive(archivePath string) (*archiveCacheEntry, error) {
	for attempt := 0; attempt < 3; attempt++ {
		info, err := os.Stat(archivePath)
		if err != nil {
			return nil, err
		}
		modTime := info.ModTime()

		acMutex.Lock()
		if entry, ok := acEntries[archivePath]; ok {
			if entry.modTime.Equal(modTime) {
				entry.refs++
				entry.lastUse = time.Now()
				acMutex.Unlock()
				return entry, nil
			}
			// File modified: remove stale entry from cache map
			if entry.refs == 0 {
				_ = entry.handle.Close()
			}
			delete(acEntries, archivePath)
		}
		acMutex.Unlock()

		flightKey := fmt.Sprintf("%s:%d", archivePath, modTime.UnixNano())
		val, err, _ := acFlight.Do(flightKey, func() (any, error) {
			handle, openErr := openArchiveHandle(archivePath)
			if openErr != nil {
				return nil, openErr
			}

			files := handle.Files()
			indexMap := make(map[string]archiveFile, len(files))
			for _, file := range files {
				if file.IsDir() {
					continue
				}
				if normalized, normErr := normalizeArchiveEntryPath(file.Name()); normErr == nil {
					indexMap[normalized] = file
				}
			}

			newEntry := &archiveCacheEntry{
				path:     archivePath,
				handle:   handle,
				indexMap: indexMap,
				refs:     0,
				lastUse:  time.Now(),
				modTime:  modTime,
			}

			acMutex.Lock()
			defer acMutex.Unlock()

			if existing, ok := acEntries[archivePath]; ok && existing.modTime.Equal(modTime) {
				_ = handle.Close()
				return existing, nil
			}
			if existing, ok := acEntries[archivePath]; ok {
				if existing.refs == 0 {
					_ = existing.handle.Close()
				}
				delete(acEntries, archivePath)
			}
			evictIdleArchiveLocked(2)
			acEntries[archivePath] = newEntry
			return newEntry, nil
		})
		if err != nil {
			return nil, err
		}

		entry := val.(*archiveCacheEntry)
		acMutex.Lock()
		if current, ok := acEntries[archivePath]; ok && current == entry {
			entry.refs++
			entry.lastUse = time.Now()
			acMutex.Unlock()
			return entry, nil
		}
		acMutex.Unlock()
	}

	return nil, fmt.Errorf("failed to acquire archive after retries: %s", archivePath)
}

func releaseArchive(entry *archiveCacheEntry) {
	acMutex.Lock()
	defer acMutex.Unlock()

	entry.refs--
	if entry.refs == 0 {
		if current, ok := acEntries[entry.path]; !ok || current != entry {
			// It was evicted or replaced while in use; close it now.
			_ = entry.handle.Close()
		} else {
			evictIdleArchiveLocked(3)
		}
	}
}

func readDirectoryPages(outputRoot string, sourceID string, chapterDir string, metadata chapterMetadata) ([]contracts.ReaderPage, error) {
	pages := make([]contracts.ReaderPage, 0)

	chapterRelativePath, err := relativePathWithinRoot(outputRoot, chapterDir)
	if err != nil {
		return nil, err
	}
	segments := strings.Split(chapterRelativePath, "/")
	for i, seg := range segments {
		segments[i] = url.PathEscape(seg)
	}
	var baseSourceURL string
	if sourceID != "" && sourceID != "default" {
		baseSourceURL = LibraryAssetPrefix + LibrarySourceAssetPrefix + url.PathEscape(sourceID) + "/" + strings.Join(segments, "/") + "/"
	} else {
		baseSourceURL = LibraryAssetPrefix + strings.Join(segments, "/") + "/"
	}

	entries, err := os.ReadDir(chapterDir)
	if err != nil {
		return nil, fmt.Errorf("read chapter directory: %w", err)
	}

	sort.SliceStable(entries, func(i, j int) bool {
		return naturalLess(entries[i].Name(), entries[j].Name())
	})
	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}

		fullPath := filepath.Join(chapterDir, entry.Name())
		if !isSupportedImagePath(fullPath) {
			continue
		}
		sourceURL := baseSourceURL + url.PathEscape(entry.Name())
		pages = append(pages, buildReaderPage(metadata, len(pages), entry.Name(), sourceURL))
	}

	return pages, nil
}

func readArchivePages(outputRoot string, sourceID string, archivePath string, files []archiveFile, metadata chapterMetadata) ([]contracts.ReaderPage, error) {
	entries, err := collectArchiveImageEntries(files)
	if err != nil {
		return nil, err
	}

	archiveRelativePath, err := relativePathWithinRoot(outputRoot, archivePath)
	if err != nil {
		return nil, err
	}
	var baseSourceURL string
	if sourceID != "" && sourceID != "default" {
		baseSourceURL = LibraryArchiveAssetPrefix + LibrarySourceAssetPrefix + url.PathEscape(sourceID) + "/" + encodePathToken(archiveRelativePath) + "/"
	} else {
		baseSourceURL = LibraryArchiveAssetPrefix + encodePathToken(archiveRelativePath) + "/"
	}

	pages := make([]contracts.ReaderPage, 0)

	sort.SliceStable(entries, func(i, j int) bool {
		return naturalLess(entries[i].normalizedPath, entries[j].normalizedPath)
	})
	for index, entry := range entries {
		sourceURL := baseSourceURL + encodePathToken(entry.normalizedPath)
		pages = append(pages, buildReaderPage(metadata, index, entry.normalizedPath, sourceURL))
	}

	return pages, nil
}

func buildReaderPage(metadata chapterMetadata, pageIndex int, fileName string, sourceURL string) contracts.ReaderPage {
	return contracts.ReaderPage{
		ID:           fmt.Sprintf("%s:%03d", metadata.id, pageIndex),
		ChapterID:    metadata.id,
		ChapterTitle: metadata.title,
		PageIndex:    pageIndex,
		FileName:     fileName,
		SourceURL:    sourceURL,
	}
}

func resolveChapterMetadata(baseName string, info ComicInfo, hasInfo bool) chapterMetadata {
	metadata := chapterMetadata{
		id:     baseName,
		title:  baseName,
		number: inferChapterNumber(baseName),
	}

	if !hasInfo {
		return metadata
	}

	if info.Number != "" {
		if val, err := strconv.ParseFloat(info.Number, 64); err == nil {
			metadata.number = val
		}
	} else if metadata.number == 0 && info.Title != "" {
		metadata.number = inferChapterNumber(info.Title)
	}
	if info.Title != "" {
		metadata.title = info.Title
	}
	metadata.group = strings.TrimSpace(info.ScanInformation)
	metadata.sourceURL = strings.TrimSpace(info.Web)
	metadata.notes = strings.TrimSpace(info.Notes)
	return metadata
}

func resolveMultiSourceArchiveAssetRequest(sourcesMap map[string]string, defaultRoot string, requestPath string) (string, string, error) {
	if !strings.HasPrefix(requestPath, LibraryArchiveAssetPrefix) {
		return "", "", fmt.Errorf("unsupported archive asset path: %s", requestPath)
	}

	trimmed := strings.TrimPrefix(requestPath, LibraryArchiveAssetPrefix)
	if trimmed == "" {
		return "", "", fmt.Errorf("empty archive asset path")
	}

	root := defaultRoot
	relativeURLPath := trimmed

	if strings.HasPrefix(trimmed, LibrarySourceAssetPrefix) {
		afterPrefix := strings.TrimPrefix(trimmed, LibrarySourceAssetPrefix)
		parts := strings.SplitN(afterPrefix, "/", 2)
		if len(parts) == 2 {
			srcID, err := url.PathUnescape(parts[0])
			if err == nil {
				relativeURLPath = parts[1]
				if r, ok := sourcesMap[srcID]; ok && r != "" {
					root = r
				}
			}
		}
	}

	pathSegments := strings.Split(relativeURLPath, "/")
	if len(pathSegments) != 2 || pathSegments[0] == "" || pathSegments[1] == "" {
		return "", "", fmt.Errorf("invalid archive asset path: %s", requestPath)
	}

	archiveRelativePath, err := decodePathToken(pathSegments[0])
	if err != nil {
		return "", "", fmt.Errorf("decode archive path: %w", err)
	}
	entryPath, err := decodePathToken(pathSegments[1])
	if err != nil {
		return "", "", fmt.Errorf("decode archive entry: %w", err)
	}

	archivePath, err := resolveArchivePathForRoot(root, archiveRelativePath)
	if err == nil && IsSupportedArchivePath(archivePath) {
		if info, statErr := os.Stat(archivePath); statErr == nil && !info.IsDir() {
			normalizedEntryPath, nErr := normalizeArchiveEntryPath(entryPath)
			if nErr == nil && !shouldIgnoreArchiveEntry(normalizedEntryPath) && isSupportedImagePath(normalizedEntryPath) {
				return archivePath, normalizedEntryPath, nil
			}
		}
	}

	// Fallback across other sources in sourcesMap
	for _, srcPath := range sourcesMap {
		if srcPath == root || srcPath == "" {
			continue
		}
		if cand, cErr := resolveArchivePathForRoot(srcPath, archiveRelativePath); cErr == nil && IsSupportedArchivePath(cand) {
			if info, statErr := os.Stat(cand); statErr == nil && !info.IsDir() {
				normalizedEntryPath, nErr := normalizeArchiveEntryPath(entryPath)
				if nErr == nil && !shouldIgnoreArchiveEntry(normalizedEntryPath) && isSupportedImagePath(normalizedEntryPath) {
					return cand, normalizedEntryPath, nil
				}
			}
		}
	}

	if err != nil {
		return "", "", err
	}
	if !IsSupportedArchivePath(archivePath) {
		return "", "", fmt.Errorf("unsupported archive extension: %s", archivePath)
	}

	normalizedEntryPath, err := normalizeArchiveEntryPath(entryPath)
	if err != nil {
		return "", "", err
	}
	if shouldIgnoreArchiveEntry(normalizedEntryPath) {
		return "", "", fmt.Errorf("unsupported archive entry: %s", normalizedEntryPath)
	}
	if !isSupportedImagePath(normalizedEntryPath) {
		return "", "", fmt.Errorf("unsupported archive entry extension: %s", normalizedEntryPath)
	}

	return archivePath, normalizedEntryPath, nil
}

func findArchiveImageEntryFromCache(cacheEntry *archiveCacheEntry, entryPath string) (archiveEntry, error) {
	if cacheEntry.indexMap != nil {
		if file, ok := cacheEntry.indexMap[entryPath]; ok {
			if shouldIgnoreArchiveEntry(entryPath) {
				return archiveEntry{}, fmt.Errorf("unsupported archive entry: %s", entryPath)
			}
			if !isSupportedImagePath(entryPath) {
				return archiveEntry{}, fmt.Errorf("unsupported archive entry extension: %s", entryPath)
			}
			return archiveEntry{
				file:           file,
				normalizedPath: entryPath,
			}, nil
		}
	}
	return findArchiveImageEntry(cacheEntry.handle.Files(), entryPath)
}

func findArchiveImageEntry(files []archiveFile, entryPath string) (archiveEntry, error) {
	for _, file := range files {
		if file.IsDir() {
			continue
		}

		normalizedEntryPath, err := normalizeArchiveEntryPath(file.Name())
		if err != nil {
			return archiveEntry{}, fmt.Errorf("normalize archive entry path: %w", err)
		}
		if normalizedEntryPath != entryPath {
			continue
		}
		if shouldIgnoreArchiveEntry(normalizedEntryPath) {
			return archiveEntry{}, fmt.Errorf("unsupported archive entry: %s", normalizedEntryPath)
		}
		if !isSupportedImagePath(normalizedEntryPath) {
			return archiveEntry{}, fmt.Errorf("unsupported archive entry extension: %s", normalizedEntryPath)
		}

		return archiveEntry{
			file:           file,
			normalizedPath: normalizedEntryPath,
		}, nil
	}

	return archiveEntry{}, &os.PathError{
		Op:   "open archive entry",
		Path: entryPath,
		Err:  os.ErrNotExist,
	}
}

func collectArchiveImageEntries(files []archiveFile) ([]archiveEntry, error) {
	entries := make([]archiveEntry, 0, len(files))
	for _, file := range files {
		if file.IsDir() {
			continue
		}

		normalizedEntryPath, err := normalizeArchiveEntryPath(file.Name())
		if err != nil {
			return nil, fmt.Errorf("normalize archive entry path: %w", err)
		}
		if shouldIgnoreArchiveEntry(normalizedEntryPath) || !isSupportedImagePath(normalizedEntryPath) {
			continue
		}

		entries = append(entries, archiveEntry{
			file:           file,
			normalizedPath: normalizedEntryPath,
		})
	}

	return entries, nil
}

func normalizeArchiveEntryPath(entryPath string) (string, error) {
	if entryPath == "" || strings.Contains(entryPath, "\x00") {
		return "", fmt.Errorf("illegal archive entry path: %s", entryPath)
	}

	normalizedPath := strings.ReplaceAll(entryPath, "\\", "/")
	normalizedPath = strings.TrimPrefix(normalizedPath, "/")
	normalizedPath = strings.TrimPrefix(normalizedPath, "./")

	cleanedPath := path.Clean(normalizedPath)
	if cleanedPath == "." || cleanedPath == ".." || strings.HasPrefix(cleanedPath, "../") {
		return "", fmt.Errorf("illegal archive entry path: %s", entryPath)
	}

	return cleanedPath, nil
}

func shouldIgnoreArchiveEntry(entryPath string) bool {
	pathSegments := strings.Split(entryPath, "/")
	for _, segment := range pathSegments {
		if segment == "" || segment == "__MACOSX" || strings.HasPrefix(segment, ".") {
			return true
		}
	}
	return false
}

func relativePathWithinRoot(root string, targetPath string) (string, error) {
	resolvedRoot, err := filepath.Abs(root)
	if err != nil {
		return "", fmt.Errorf("abs output root: %w", err)
	}
	if symlinkResolvedRoot, symlinkErr := filepath.EvalSymlinks(resolvedRoot); symlinkErr == nil {
		resolvedRoot = cleanExtendedPath(symlinkResolvedRoot)
	} else {
		resolvedRoot = cleanExtendedPath(resolvedRoot)
	}

	resolvedTargetPath, err := filepath.Abs(targetPath)
	if err != nil {
		return "", fmt.Errorf("abs file path: %w", err)
	}
	if symlinkResolvedTargetPath, symlinkErr := filepath.EvalSymlinks(resolvedTargetPath); symlinkErr == nil {
		resolvedTargetPath = cleanExtendedPath(symlinkResolvedTargetPath)
	} else {
		resolvedTargetPath = cleanExtendedPath(resolvedTargetPath)
	}

	relativePath, err := robustRel(resolvedRoot, resolvedTargetPath)
	if err != nil {
		return "", fmt.Errorf("derive asset relative path: %w", err)
	}

	relativePath = filepath.ToSlash(relativePath)
	if relativePath == "." || relativePath == ".." || strings.HasPrefix(relativePath, "../") || strings.Contains(relativePath, "\x00") {
		return "", fmt.Errorf("illegal asset relative path: %s", relativePath)
	}

	return relativePath, nil
}

func resolveWithinRoot(root string, relativePath string) (string, error) {
	if relativePath == "" {
		return "", fmt.Errorf("empty relative path")
	}

	cleanedPath := filepath.Clean(relativePath)
	if cleanedPath == "." || filepath.IsAbs(cleanedPath) || strings.Contains(cleanedPath, "\x00") {
		return "", fmt.Errorf("illegal relative path: %s", relativePath)
	}

	absoluteRoot, err := filepath.Abs(root)
	if err != nil {
		return "", fmt.Errorf("abs root: %w", err)
	}
	absoluteTarget := filepath.Join(absoluteRoot, cleanedPath)
	absoluteTarget, err = filepath.Abs(absoluteTarget)
	if err != nil {
		return "", fmt.Errorf("abs target: %w", err)
	}

	resolvedRoot, err := filepath.EvalSymlinks(absoluteRoot)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		// Fallback to absolute path on Windows if EvalSymlinks fails (e.g. OneDrive)
		resolvedRoot = absoluteRoot
	}
	if resolvedRoot == "" {
		resolvedRoot = absoluteRoot
	} else {
		resolvedRoot = cleanExtendedPath(resolvedRoot)
	}

	resolvedTarget, err := filepath.EvalSymlinks(absoluteTarget)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		// Fallback
		resolvedTarget = absoluteTarget
	}
	if resolvedTarget == "" {
		resolvedTarget = filepath.Join(resolvedRoot, cleanedPath)
	} else {
		resolvedTarget = cleanExtendedPath(resolvedTarget)
	}

	relativeToRoot, err := robustRel(resolvedRoot, resolvedTarget)
	if err != nil {
		return "", fmt.Errorf("derive root-relative path: %w", err)
	}
	if relativeToRoot == "." || strings.HasPrefix(relativeToRoot, ".."+string(filepath.Separator)) || relativeToRoot == ".." {
		return "", fmt.Errorf("path escapes manga root")
	}

	return resolvedTarget, nil
}

func encodePathToken(value string) string {
	return base64.RawURLEncoding.EncodeToString([]byte(value))
}

func decodePathToken(value string) (string, error) {
	decoded, err := base64.RawURLEncoding.DecodeString(value)
	if err != nil {
		return "", err
	}
	return string(decoded), nil
}

const mangaIDDelimiter = "::"

func EncodeMangaIDWithSource(sourceID, relativePath string) string {
	if sourceID == "" || sourceID == "default" {
		return base64.RawURLEncoding.EncodeToString([]byte(filepath.ToSlash(relativePath)))
	}
	combined := sourceID + mangaIDDelimiter + filepath.ToSlash(relativePath)
	return base64.RawURLEncoding.EncodeToString([]byte(combined))
}

func DecodeMangaIDWithSource(identifier string) (string, string, error) {
	decoded, err := base64.RawURLEncoding.DecodeString(identifier)
	if err != nil {
		return "", "", fmt.Errorf("decode manga id: %w", err)
	}
	decodedStr := string(decoded)
	if idx := strings.Index(decodedStr, mangaIDDelimiter); idx >= 0 {
		sourceID := decodedStr[:idx]
		relPath := filepath.FromSlash(decodedStr[idx+len(mangaIDDelimiter):])
		return sourceID, relPath, nil
	}
	return "default", filepath.FromSlash(decodedStr), nil
}

func encodeMangaID(relativePath string) string {
	return EncodeMangaIDWithSource("default", relativePath)
}

func inferChapterNumber(chapterDirName string) float64 {
	label := chapterDirName
	if dashIndex := strings.Index(label, " - "); dashIndex >= 0 {
		label = label[:dashIndex]
	}
	label = strings.ReplaceAll(label, "_", ".")

	for index := 0; index < len(label); index += 1 {
		if !isASCIIDigit(label[index]) {
			continue
		}

		end := index + 1
		for end < len(label) && isASCIIDigit(label[end]) {
			end++
		}
		if end < len(label) && label[end] == '.' {
			decimalEnd := end + 1
			for decimalEnd < len(label) && isASCIIDigit(label[decimalEnd]) {
				decimalEnd++
			}
			if decimalEnd > end+1 {
				end = decimalEnd
			}
		}

		value, err := strconv.ParseFloat(label[index:end], 64)
		if err == nil {
			return value
		}
	}

	return 0
}

func chapterLess(left chapterSource, right chapterSource) bool {
	if left.number != right.number {
		return left.number < right.number
	}
	if left.title != right.title {
		return naturalLess(left.title, right.title)
	}
	if left.id != right.id {
		return naturalLess(left.id, right.id)
	}
	return naturalLess(left.localPath, right.localPath)
}

func naturalLess(left string, right string) bool {
	leftIndex := 0
	rightIndex := 0

	for leftIndex < len(left) && rightIndex < len(right) {
		leftChar := left[leftIndex]
		rightChar := right[rightIndex]

		if isASCIIDigit(leftChar) && isASCIIDigit(rightChar) {
			leftEnd := leftIndex
			for leftEnd < len(left) && isASCIIDigit(left[leftEnd]) {
				leftEnd++
			}
			rightEnd := rightIndex
			for rightEnd < len(right) && isASCIIDigit(right[rightEnd]) {
				rightEnd++
			}

			leftNumStart := leftIndex
			for leftNumStart < leftEnd && left[leftNumStart] == '0' {
				leftNumStart++
			}
			rightNumStart := rightIndex
			for rightNumStart < rightEnd && right[rightNumStart] == '0' {
				rightNumStart++
			}

			leftLen := leftEnd - leftNumStart
			rightLen := rightEnd - rightNumStart

			if leftLen == 0 {
				leftLen = 1
				leftNumStart = leftEnd - 1
			}
			if rightLen == 0 {
				rightLen = 1
				rightNumStart = rightEnd - 1
			}

			if leftLen != rightLen {
				return leftLen < rightLen
			}

			leftNumber := left[leftNumStart:leftEnd]
			rightNumber := right[rightNumStart:rightEnd]
			if leftNumber != rightNumber {
				return leftNumber < rightNumber
			}

			leftRun := left[leftIndex:leftEnd]
			rightRun := right[rightIndex:rightEnd]
			if leftRun != rightRun {
				return leftRun < rightRun
			}

			leftIndex = leftEnd
			rightIndex = rightEnd
			continue
		}

		if leftChar != rightChar {
			return leftChar < rightChar
		}

		leftIndex++
		rightIndex++
	}

	if len(left) != len(right) {
		return len(left) < len(right)
	}

	return left < right
}

func resolveChapterDescriptors(dirPath string) ([]chapterSourceDescriptor, error) {
	hasImages, err := dirHasImages(dirPath)
	if err != nil {
		return nil, err
	}
	if hasImages {
		return []chapterSourceDescriptor{{
			kind: chapterSourceDirectory,
			path: dirPath,
			name: filepath.Base(dirPath),
		}}, nil
	}

	entries, err := os.ReadDir(dirPath)
	if err != nil {
		return nil, err
	}
	var descriptors []chapterSourceDescriptor
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		switch {
		case entry.IsDir():
			subDir := filepath.Join(dirPath, entry.Name())
			subDescriptors, err := resolveChapterDescriptors(subDir)
			if err != nil {
				return nil, err
			}
			descriptors = append(descriptors, subDescriptors...)
		case IsSupportedArchivePath(entry.Name()):
			descriptors = append(descriptors, chapterSourceDescriptor{
				kind: chapterSourceArchive,
				path: filepath.Join(dirPath, entry.Name()),
				name: entry.Name(),
			})
		}
	}
	return descriptors, nil
}

func dirHasImages(dir string) (bool, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false, err
	}
	for _, entry := range entries {
		if !entry.IsDir() && isSupportedImagePath(entry.Name()) {
			return true, nil
		}
	}
	return false, nil
}

func isASCIIDigit(value byte) bool {
	return value >= '0' && value <= '9'
}

func IsSupportedArchivePath(filePath string) bool {
	switch strings.ToLower(path.Ext(filepath.ToSlash(filePath))) {
	case ".zip", ".cbz", ".cbr", ".rar":
		return true
	default:
		return false
	}
}

func contentTypeForImagePath(filePath string) string {
	contentType := mime.TypeByExtension(strings.ToLower(path.Ext(filePath)))
	if contentType == "" {
		return "application/octet-stream"
	}
	return contentType
}

func isSupportedImagePath(filePath string) bool {
	switch strings.ToLower(path.Ext(filepath.ToSlash(filePath))) {
	case ".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif":
		return true
	default:
		return false
	}
}

func fileExists(filePath string) bool {
	info, err := os.Stat(filePath)
	return err == nil && !info.IsDir()
}

func cleanExtendedPath(p string) string {
	if strings.HasPrefix(p, `\\?\UNC\`) {
		return `\\` + p[8:]
	}
	if strings.HasPrefix(p, `\\?\`) && len(p) >= 6 && p[5] == ':' {
		return p[4:]
	}
	if strings.HasPrefix(p, `\??\`) && len(p) >= 6 && p[5] == ':' {
		return p[4:]
	}
	return p
}

func robustRel(base, targ string) (string, error) {
	rel, err := filepath.Rel(base, targ)
	if err == nil && !strings.HasPrefix(rel, "..") {
		return rel, nil
	}

	baseLower := strings.ToLower(base)
	targLower := strings.ToLower(targ)
	relLower, errLower := filepath.Rel(baseLower, targLower)
	if errLower == nil && !strings.HasPrefix(relLower, "..") {
		if strings.HasPrefix(targLower, baseLower) {
			prefixLen := len(base)
			if !strings.HasSuffix(baseLower, string(filepath.Separator)) {
				prefixLen++
			}
			if prefixLen <= len(targ) {
				return targ[prefixLen:], nil
			}
			return ".", nil
		}
	}

	return rel, err
}

func collectionKey(sourceID, path string) string {
	if sourceID == "" {
		sourceID = "default"
	}
	return sourceID + "::" + path
}

// ApplyPinsAndSort applies pin statuses, updates collection covers if child mangas are pinned,
// and sorts items (pinned items first, followed by default sorting).
// collectionKey(sourceID, path) isolates collections between different sources.
func ApplyPinsAndSort(items []contracts.LibraryManga, pins map[string]string) []contracts.LibraryManga {
	if len(items) == 0 {
		return []contracts.LibraryManga{}
	}

	result := make([]contracts.LibraryManga, len(items))
	copy(result, items)

	// 1. Assign pin status to each item
	for i := range result {
		if pinnedAt, ok := pins[result[i].ID]; ok {
			result[i].IsPinned = true
			result[i].PinnedAt = pinnedAt
		} else {
			result[i].IsPinned = false
			result[i].PinnedAt = ""
		}
	}

	// 2. Map collection children by SourceID + ParentPath
	collChildren := make(map[string][]contracts.LibraryManga)
	for _, item := range result {
		if item.ParentPath != "" {
			k := collectionKey(item.SourceID, item.ParentPath)
			collChildren[k] = append(collChildren[k], item)
		}
	}

	// 3. For each collection, check if any of its children are pinned.
	// If so, update the collection's cover to the top pinned child manga's cover.
	for i := range result {
		if result[i].IsCollection {
			k := collectionKey(result[i].SourceID, result[i].RelativePath)
			children := collChildren[k]
			var pinnedChildren []contracts.LibraryManga
			for _, child := range children {
				if child.IsPinned {
					pinnedChildren = append(pinnedChildren, child)
				}
			}
			if len(pinnedChildren) > 0 {
				sort.SliceStable(pinnedChildren, func(ci, cj int) bool {
					if pinnedChildren[ci].PinnedAt != pinnedChildren[cj].PinnedAt {
						return pinnedChildren[ci].PinnedAt > pinnedChildren[cj].PinnedAt
					}
					return pinnedChildren[ci].LastUpdated > pinnedChildren[cj].LastUpdated
				})
				if pinnedChildren[0].CoverImageURL != "" {
					result[i].CoverImageURL = pinnedChildren[0].CoverImageURL
				}
			}
		}
	}

	// 4. Separate root items and child items for sorting
	var rootItems []contracts.LibraryManga
	collChildrenMap := make(map[string][]contracts.LibraryManga)
	for _, item := range result {
		if item.ParentPath == "" {
			rootItems = append(rootItems, item)
		} else {
			k := collectionKey(item.SourceID, item.ParentPath)
			collChildrenMap[k] = append(collChildrenMap[k], item)
		}
	}

	// Sort root items: pinned first (by PinnedAt DESC), then by LastUpdated DESC
	sort.SliceStable(rootItems, func(i, j int) bool {
		if rootItems[i].IsPinned != rootItems[j].IsPinned {
			return rootItems[i].IsPinned
		}
		if rootItems[i].IsPinned && rootItems[j].IsPinned {
			if rootItems[i].PinnedAt != rootItems[j].PinnedAt {
				return rootItems[i].PinnedAt > rootItems[j].PinnedAt
			}
		}
		return rootItems[i].LastUpdated > rootItems[j].LastUpdated
	})

	// Sort each collection's children: pinned first (by PinnedAt DESC), then natural title order
	for k := range collChildrenMap {
		children := collChildrenMap[k]
		sort.SliceStable(children, func(i, j int) bool {
			if children[i].IsPinned != children[j].IsPinned {
				return children[i].IsPinned
			}
			if children[i].IsPinned && children[j].IsPinned {
				if children[i].PinnedAt != children[j].PinnedAt {
					return children[i].PinnedAt > children[j].PinnedAt
				}
			}
			return naturalLess(children[i].Title, children[j].Title)
		})
		collChildrenMap[k] = children
	}

	// Combine rootItems and all children in order
	sortedResult := make([]contracts.LibraryManga, 0, len(result))
	sortedResult = append(sortedResult, rootItems...)
	for _, item := range rootItems {
		if item.IsCollection {
			k := collectionKey(item.SourceID, item.RelativePath)
			if children, ok := collChildrenMap[k]; ok {
				sortedResult = append(sortedResult, children...)
				delete(collChildrenMap, k)
			}
		}
	}
	for _, children := range collChildrenMap {
		sortedResult = append(sortedResult, children...)
	}

	return sortedResult
}
