package copymanga

import (
	"bytes"
	"context"
	cryptorand "crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"math/rand"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sakagamijun/panelneko-reader/internal/contracts"
	"github.com/sakagamijun/panelneko-reader/internal/crypto"
	"github.com/sakagamijun/panelneko-reader/internal/logger"
)

const (
	SiteName              = "copymanga"
	DefaultAPIDomain      = "api.copy202601.com"
	UserAgent             = "COPY/3.0.0"
	DefaultTimeoutSecs    = 15
	Salt                  = 1729
	maxImageDownloadBytes = 50 * 1024 * 1024 // 50 MiB per page
	maxPooledPageBufCap   = 2 * 1024 * 1024  // 2 MiB max capacity returned to sync.Pool
	maxDrainResponseBytes = 64 * 1024
)

var bufferPool = sync.Pool{
	New: func() any {
		b := make([]byte, 64*1024) // 64KB chunk buffer
		return &b
	},
}

var pageBufferPool = sync.Pool{
	New: func() any {
		b := make([]byte, 0, 256*1024) // 256KB buffer for atomic page buffering
		return bytes.NewBuffer(b)
	},
}

type CDNNode struct {
	Host         string
	Failures     atomic.Int32
	CoolingUntil atomic.Int64 // Unix timestamp in seconds
}

func (n *CDNNode) IsHealthy() bool {
	coolUntil := n.CoolingUntil.Load()
	if coolUntil > 0 {
		if time.Now().Unix() < coolUntil {
			return false
		}
		n.CoolingUntil.Store(0)
		n.Failures.Store(0)
	}
	return true
}

func (n *CDNNode) RecordFailure() {
	fails := n.Failures.Add(1)
	if fails >= 2 {
		// Cool down for 60 seconds
		n.CoolingUntil.Store(time.Now().Unix() + 60)
	}
}

func (n *CDNNode) RecordSuccess() {
	n.Failures.Store(0)
}

type AccountStore interface {
	GetCopyMangaAccounts() ([]contracts.CopyMangaAccount, error)
	SaveCopyMangaAccount(acc contracts.CopyMangaAccount) error
	UpdateCopyMangaAccountLimited(username string, limitedAt int64) error
	UpdateCopyMangaAccountToken(username string, token string, lastCheckedAt int64) error
}

type Client struct {
	httpClient          *http.Client
	imgClient           *http.Client
	apiDomain           string
	userConfiguredToken string
	userUsername        string
	userPasswordEnc     string
	userLimitedAt       int64
	token               string
	cdnMode             string // "official" | "striped"
	cdnNodes            []*CDNNode
	retryBackoffs       []time.Duration
	store               AccountStore
	accountLock         sync.Mutex
	registerMu          sync.Mutex
	paceMu              sync.Mutex
	lastReqTime         time.Time
	mu                  sync.RWMutex
}

func NewClient(apiDomain string, token string, timeoutSeconds int) *Client {
	if apiDomain == "" {
		apiDomain = DefaultAPIDomain
	}
	apiDomain = strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(apiDomain), "https://"), "http://")
	apiDomain = strings.TrimRight(apiDomain, "/")

	if timeoutSeconds <= 0 {
		timeoutSeconds = DefaultTimeoutSecs
	}

	transport := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		MaxIdleConns:          100,
		MaxIdleConnsPerHost:   20,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
	}

	imgTimeoutSeconds := timeoutSeconds * 2
	if imgTimeoutSeconds < 60 {
		imgTimeoutSeconds = 60
	}

	client := &Client{
		httpClient: &http.Client{
			Timeout:   time.Duration(timeoutSeconds) * time.Second,
			Transport: transport,
		},
		imgClient: &http.Client{
			Timeout:   time.Duration(imgTimeoutSeconds) * time.Second,
			Transport: transport,
		},
		apiDomain:           apiDomain,
		userConfiguredToken: token,
		token:               token,
		cdnMode:             "official",
		cdnNodes:            nil,
		retryBackoffs:       []time.Duration{15 * time.Second, 30 * time.Second},
	}
	return client
}

func (c *Client) SetStore(s AccountStore) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.store = s
}

func (c *Client) getStore() AccountStore {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.store
}

func (c *Client) SetUserCredentials(username, encPassword string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.userUsername = username
	c.userPasswordEnc = encPassword
}

func (c *Client) LoginUser(ctx context.Context, username, password string) (string, error) {
	return c.loginWithAccount(ctx, username, password)
}

func (c *Client) SetRetryBackoffs(backoffs []time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.retryBackoffs = backoffs
}

func (c *Client) SetCDNSettings(mode string, customCDNs []string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if mode != "striped" {
		c.cdnMode = "official"
	} else {
		c.cdnMode = "striped"
	}

	if len(customCDNs) > 0 {
		var nodes []*CDNNode
		for _, raw := range customCDNs {
			h := strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(raw), "https://"), "http://")
			h = strings.Trim(h, "/")
			if h != "" {
				nodes = append(nodes, &CDNNode{Host: h})
			}
		}
		if len(nodes) > 0 {
			c.cdnNodes = nodes
			return
		}
	}
	// Without user-configured custom CDN hosts, keep cdnNodes empty so downloads always use the official API URL.
	c.cdnNodes = nil
}

func (c *Client) SetAPIDomain(domain string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if domain == "" {
		domain = DefaultAPIDomain
	}
	domain = strings.TrimPrefix(strings.TrimPrefix(strings.TrimSpace(domain), "https://"), "http://")
	c.apiDomain = strings.TrimRight(domain, "/")
}

// SetUserToken updates the user-configured token and the active token together.
// Clearing it makes acquireToken fall back to the account pool. The cooldown is
// only reset when the token actually changes so routine settings saves do not
// bypass a 210 rate-limit cooldown.
func (c *Client) SetUserToken(token string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	trimmed := strings.TrimSpace(token)
	if c.userConfiguredToken != trimmed {
		c.userLimitedAt = 0
	}
	c.userConfiguredToken = trimmed
	c.token = trimmed
}

func (c *Client) getDomain() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.apiDomain
}

func (c *Client) getToken() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.token
}

func (c *Client) defaultHeaders(req *http.Request, explicitToken string) {
	req.Header.Set("User-Agent", UserAgent)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("version", "2025.08.15")
	req.Header.Set("platform", "1")
	req.Header.Set("webp", "1")
	req.Header.Set("region", "1")

	tok := explicitToken
	if tok == "" {
		tok = c.getToken()
	}
	if tok != "" {
		req.Header.Set("authorization", "Token "+tok)
	}
}

type copyAPIResponse struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Results json.RawMessage `json:"results"`
}

func drainAndClose(body io.ReadCloser) {
	if body == nil {
		return
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(body, maxDrainResponseBytes))
	_ = body.Close()
}

func putPageBuffer(buf *bytes.Buffer) {
	if buf == nil {
		return
	}
	if buf.Cap() <= maxPooledPageBufCap {
		buf.Reset()
		pageBufferPool.Put(buf)
	}
}

func (c *Client) paceRequest(ctx context.Context) error {
	c.paceMu.Lock()
	now := time.Now()
	var wait time.Duration
	if !c.lastReqTime.IsZero() {
		nextAllowed := c.lastReqTime.Add(1000 * time.Millisecond)
		if nextAllowed.After(now) {
			wait = nextAllowed.Sub(now)
			c.lastReqTime = nextAllowed
		} else {
			c.lastReqTime = now
		}
	} else {
		c.lastReqTime = now
	}
	c.paceMu.Unlock()

	if wait > 0 {
		timer := time.NewTimer(wait)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	return nil
}

func (c *Client) getJSON(ctx context.Context, endpoint string, query url.Values, target any) error {
	if err := c.paceRequest(ctx); err != nil {
		return err
	}
	domain := c.getDomain()

	scheme := "https"
	if strings.HasPrefix(domain, "127.0.0.1") || strings.HasPrefix(domain, "localhost") {
		scheme = "http"
	}
	fullURL := fmt.Sprintf("%s://%s%s", scheme, domain, endpoint)
	if len(query) > 0 {
		fullURL += "?" + query.Encode()
	}

	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		token, username, err := c.acquireToken(ctx)
		if err != nil {
			return err
		}

		req, err := http.NewRequestWithContext(ctx, http.MethodGet, fullURL, nil)
		if err != nil {
			return err
		}
		c.defaultHeaders(req, token)

		resp, err := c.httpClient.Do(req)
		if err != nil {
			return err
		}

		if resp.StatusCode == 210 {
			drainAndClose(resp.Body)
			c.markAccountLimited(username)
			lastErr = fmt.Errorf("risk control 210: account rate-limited")
			continue
		}

		if resp.StatusCode == 401 && username != "" {
			drainAndClose(resp.Body)
			if _, refreshErr := c.lazyRefreshToken(ctx, username); refreshErr != nil {
				logger.Get().Warn("CopyManga lazy token refresh failed for %s: %v", username, refreshErr)
			}
			lastErr = fmt.Errorf("token expired (401)")
			continue
		}

		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			drainAndClose(resp.Body)
			return fmt.Errorf("copymanga api error status %d", resp.StatusCode)
		}

		var base copyAPIResponse
		err = json.NewDecoder(resp.Body).Decode(&base)
		drainAndClose(resp.Body)
		if err != nil {
			return fmt.Errorf("decode copymanga response: %w", err)
		}
		if base.Code != 200 {
			return fmt.Errorf("copymanga api code %d: %s", base.Code, base.Message)
		}

		if target != nil && len(base.Results) > 0 {
			if err := json.Unmarshal(base.Results, target); err != nil {
				return fmt.Errorf("decode copymanga results: %w", err)
			}
		}
		return nil
	}

	return lastErr
}

type searchComicItem struct {
	Name     string `json:"name"`
	PathWord string `json:"path_word"`
	Author   []struct {
		Name string `json:"name"`
	} `json:"author"`
	Cover  string `json:"cover"`
	Brief  string `json:"brief"`
	Status struct {
		Value   int    `json:"value"`
		Display string `json:"display"`
	} `json:"status"`
	DatetimeUpdated string `json:"datetime_updated"`
}

type searchResultsData struct {
	List   []searchComicItem `json:"list"`
	Total  int               `json:"total"`
	Limit  int               `json:"limit"`
	Offset int               `json:"offset"`
}

func (c *Client) SearchManga(ctx context.Context, query string, page int, limit int) (contracts.OnlineSearchResult, error) {
	if page <= 0 {
		page = 1
	}
	if limit <= 0 {
		limit = 20
	}
	offset := (page - 1) * limit

	q := url.Values{}
	q.Set("q", strings.TrimSpace(query))
	q.Set("limit", strconv.Itoa(limit))
	q.Set("offset", strconv.Itoa(offset))
	q.Set("platform", "1")

	var data searchResultsData
	if err := c.getJSON(ctx, "/api/v3/search/comic", q, &data); err != nil {
		return contracts.OnlineSearchResult{}, err
	}

	items := make([]contracts.OnlineMangaItem, 0, len(data.List))
	for _, it := range data.List {
		authors := make([]string, 0, len(it.Author))
		for _, a := range it.Author {
			if strings.TrimSpace(a.Name) != "" {
				authors = append(authors, strings.TrimSpace(a.Name))
			}
		}

		statusStr := it.Status.Display
		if it.Status.Value == 0 {
			statusStr = "ongoing"
		} else if it.Status.Value == 1 {
			statusStr = "completed"
		}

		items = append(items, contracts.OnlineMangaItem{
			ID:          it.PathWord,
			Source:      SiteName,
			Title:       it.Name,
			Author:      strings.Join(authors, ", "),
			CoverURL:    it.Cover,
			Status:      statusStr,
			Description: it.Brief,
			UpdateTime:  it.DatetimeUpdated,
		})
	}

	totalPages := 1
	if data.Total > 0 && limit > 0 {
		totalPages = (data.Total + limit - 1) / limit
	}

	return contracts.OnlineSearchResult{
		Items:      items,
		TotalItems: data.Total,
		Page:       page,
		TotalPages: totalPages,
	}, nil
}

type comicDetailData struct {
	Comic struct {
		Name     string `json:"name"`
		PathWord string `json:"path_word"`
		Brief    string `json:"brief"`
		Cover    string `json:"cover"`
		Author   []struct {
			Name string `json:"name"`
		} `json:"author"`
	} `json:"comic"`
	Groups map[string]struct {
		Name     string `json:"name"`
		PathWord string `json:"path_word"`
	} `json:"groups"`
}

type chapterItemInList struct {
	UUID    string  `json:"uuid"`
	Name    string  `json:"name"`
	Index   float64 `json:"index"`
	Ordered *int64  `json:"ordered"`
}

type chaptersRespData struct {
	List  []chapterItemInList `json:"list"`
	Total int                 `json:"total"`
}

type groupTarget struct {
	pathWord string
	name     string
}

func extractOrderedGroups(detail comicDetailData) []groupTarget {
	if len(detail.Groups) == 0 {
		return []groupTarget{{pathWord: "default", name: "话"}}
	}
	var targetGroups []groupTarget
	if def, ok := detail.Groups["default"]; ok {
		name := def.Name
		if name == "" {
			name = "话"
		}
		targetGroups = append(targetGroups, groupTarget{pathWord: "default", name: name})
	}
	if tb, ok := detail.Groups["tankobon"]; ok {
		name := tb.Name
		if name == "" {
			name = "卷"
		}
		targetGroups = append(targetGroups, groupTarget{pathWord: "tankobon", name: name})
	}
	for k, v := range detail.Groups {
		if k != "default" && k != "tankobon" {
			name := v.Name
			if name == "" {
				name = k
			}
			targetGroups = append(targetGroups, groupTarget{pathWord: k, name: name})
		}
	}
	return targetGroups
}

func (c *Client) GetMangaGroups(ctx context.Context, comicPathWord string) ([]string, error) {
	q := url.Values{}
	q.Set("platform", "1")

	var detail comicDetailData
	if err := c.getJSON(ctx, "/api/v3/comic2/"+url.PathEscape(comicPathWord), q, &detail); err != nil {
		return nil, err
	}

	ordered := extractOrderedGroups(detail)
	groups := make([]string, 0, len(ordered))
	for _, g := range ordered {
		groups = append(groups, g.name)
	}
	return groups, nil
}

func (c *Client) GetMangaChapters(ctx context.Context, comicPathWord string) ([]contracts.OnlineMangaChapter, error) {
	q := url.Values{}
	q.Set("platform", "1")

	var detail comicDetailData
	if err := c.getJSON(ctx, "/api/v3/comic2/"+url.PathEscape(comicPathWord), q, &detail); err != nil {
		return nil, err
	}

	targetGroups := extractOrderedGroups(detail)

	limit := 100
	var allChapters []contracts.OnlineMangaChapter

	for _, grp := range targetGroups {
		offset := 0
		for {
			cq := url.Values{}
			cq.Set("limit", strconv.Itoa(limit))
			cq.Set("offset", strconv.Itoa(offset))

			var chResp chaptersRespData
			err := c.getJSON(ctx, fmt.Sprintf("/api/v3/comic/%s/group/%s/chapters", url.PathEscape(comicPathWord), url.PathEscape(grp.pathWord)), cq, &chResp)
			if err != nil {
				return nil, err
			}

			for _, ch := range chResp.List {
				num := ch.Index
				var orderedVal int64
				if ch.Ordered != nil {
					orderedVal = *ch.Ordered
					num = float64(orderedVal) / 10.0
				}
				allChapters = append(allChapters, contracts.OnlineMangaChapter{
					ID:            ch.UUID,
					MangaID:       comicPathWord,
					Source:        SiteName,
					Title:         ch.Name,
					Number:        num,
					Ordered:       orderedVal,
					Group:         grp.name,
					GroupPathWord: grp.pathWord,
				})
			}

			offset += limit
			if offset >= chResp.Total || len(chResp.List) == 0 {
				break
			}
		}
	}

	return allChapters, nil
}

type chapterDetailData struct {
	Chapter struct {
		ComicPathWord string  `json:"comic_path_word"`
		Name          string  `json:"name"`
		Index         float64 `json:"index"`
		Ordered       *int64  `json:"ordered"`
		Words         []int   `json:"words"`
		Contents      []struct {
			URL string `json:"url"`
		} `json:"contents"`
	} `json:"chapter"`
}

func (c *Client) GetChapterImageURLs(ctx context.Context, comicPathWord, chapterUUID string) ([]string, error) {
	q := url.Values{}
	q.Set("platform", "1")

	var ch chapterDetailData
	err := c.getJSON(ctx, fmt.Sprintf("/api/v3/comic/%s/chapter2/%s", url.PathEscape(comicPathWord), url.PathEscape(chapterUUID)), q, &ch)
	if err != nil {
		return nil, err
	}

	rawURLs := make([]string, len(ch.Chapter.Contents))
	for i, item := range ch.Chapter.Contents {
		raw := strings.TrimSpace(item.URL)
		if raw != "" {
			// Upgrade default 800px preview resolution to 1500px high quality image
			raw = strings.ReplaceAll(raw, ".c800x.", ".c1500x.")
		}
		rawURLs[i] = raw
	}

	if len(ch.Chapter.Words) > 0 {
		rawURLs = ReorderImageURLsByWords(rawURLs, ch.Chapter.Words)
	}

	urls := make([]string, 0, len(rawURLs))
	for _, u := range rawURLs {
		if u != "" {
			urls = append(urls, u)
		}
	}
	return urls, nil
}

// ReorderImageURLsByWords maps the scrambled image URLs according to CopyManga's words permutation array.
// In CopyManga API, words[i] represents the sequential 0-based (or 1-based) page index of contents[i].
func ReorderImageURLsByWords(urls []string, words []int) []string {
	n := len(urls)
	if n <= 1 || len(words) != n {
		return urls
	}

	minIdx := words[0]
	maxIdx := words[0]
	for _, idx := range words[1:] {
		if idx < minIdx {
			minIdx = idx
		}
		if idx > maxIdx {
			maxIdx = idx
		}
	}

	offset := 0
	if minIdx == 0 && maxIdx == n-1 {
		offset = 0
	} else if minIdx == 1 && maxIdx == n {
		offset = 1
	} else {
		// Out-of-range bounds, return unmodified URLs safely
		return urls
	}

	seen := make([]bool, n)
	for _, idx := range words {
		normalized := idx - offset
		if normalized < 0 || normalized >= n || seen[normalized] {
			// Duplicate or illegal index, return unmodified URLs safely
			return urls
		}
		seen[normalized] = true
	}

	result := make([]string, n)
	for i, idx := range words {
		result[idx-offset] = urls[i]
	}
	return result
}

func (c *Client) GetStripedCDNURL(originalURL string, pageIndex int) string {
	c.mu.RLock()
	mode := c.cdnMode
	nodes := c.cdnNodes
	c.mu.RUnlock()

	if mode != "striped" || len(nodes) == 0 {
		return originalURL
	}

	u, err := url.Parse(originalURL)
	if err != nil {
		return originalURL
	}

	healthyNodes := make([]*CDNNode, 0, len(nodes))
	for _, n := range nodes {
		if n.IsHealthy() {
			healthyNodes = append(healthyNodes, n)
		}
	}
	if len(healthyNodes) == 0 {
		return originalURL
	}

	idx := pageIndex % len(healthyNodes)
	if idx < 0 {
		idx += len(healthyNodes)
	}
	selected := healthyNodes[idx]
	u.Host = selected.Host
	return u.String()
}

func (c *Client) RecordCDNResult(usedURL string, success bool) {
	u, err := url.Parse(usedURL)
	if err != nil {
		return
	}
	c.mu.RLock()
	nodes := append([]*CDNNode(nil), c.cdnNodes...)
	c.mu.RUnlock()
	for _, n := range nodes {
		if n.Host == u.Host {
			if success {
				n.RecordSuccess()
			} else {
				n.RecordFailure()
			}
			break
		}
	}
}

// DownloadImageStream downloads an image into writer with buffer pool and server-friendly in-stream retries
func (c *Client) DownloadImageStream(ctx context.Context, targetURL string, writer io.Writer) error {
	return c.downloadImageWithResolver(ctx, func(_ int, _ int) string {
		return targetURL
	}, writer)
}

func (c *Client) downloadImageWithResolver(ctx context.Context, resolveURL func(attempt int, maxAttempts int) string, writer io.Writer) error {
	c.mu.RLock()
	backoffs := c.retryBackoffs
	if len(backoffs) == 0 {
		backoffs = []time.Duration{15 * time.Second, 30 * time.Second}
	}
	c.mu.RUnlock()

	maxAttempts := len(backoffs) + 1
	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if attempt > 0 {
			backoff := backoffs[attempt-1]
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(backoff):
			}
		}

		targetURL := resolveURL(attempt, maxAttempts)

		req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
		if err != nil {
			return err
		}
		req.Header.Set("User-Agent", UserAgent)
		req.Header.Set("Accept", "image/webp,image/apng,image/*,*/*;q=0.8")
		req.Header.Set("Referer", "https://copymanga.tv/")

		resp, err := c.imgClient.Do(req)
		if err != nil {
			c.RecordCDNResult(targetURL, false)
			lastErr = err
			continue
		}

		// Fail fast on 404 Not Found to avoid wasteful retries against missing assets
		if resp.StatusCode == http.StatusNotFound {
			drainAndClose(resp.Body)
			return fmt.Errorf("image not found (404): %s", targetURL)
		}

		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			drainAndClose(resp.Body)
			c.RecordCDNResult(targetURL, false)
			lastErr = fmt.Errorf("image fetch status %d", resp.StatusCode)
			continue
		}

		pageBuf := pageBufferPool.Get().(*bytes.Buffer)
		pageBuf.Reset()

		bufPtr := bufferPool.Get().(*[]byte)
		written, err := io.CopyBuffer(pageBuf, io.LimitReader(resp.Body, maxImageDownloadBytes+1), *bufPtr)
		bufferPool.Put(bufPtr)
		drainAndClose(resp.Body)

		if err != nil {
			putPageBuffer(pageBuf)
			c.RecordCDNResult(targetURL, false)
			lastErr = err
			continue
		}
		if written > maxImageDownloadBytes {
			putPageBuffer(pageBuf)
			return fmt.Errorf("image exceeds maximum allowed size (%d bytes): %s", maxImageDownloadBytes, targetURL)
		}

		_, err = pageBuf.WriteTo(writer)
		putPageBuffer(pageBuf)
		if err != nil {
			return err
		}

		c.RecordCDNResult(targetURL, true)
		return nil
	}

	return fmt.Errorf("download image failed after %d attempts: %w", maxAttempts, lastErr)
}

var _ contracts.MangaProvider = (*Client)(nil)

func (c *Client) ID() string {
	return SiteName
}

func (c *Client) ComicWebURL(mangaID string) string {
	return fmt.Sprintf("https://copymanga.tv/comic/%s", mangaID)
}

func (c *Client) GetChapterPages(ctx context.Context, mangaID string, chapterID string) ([]string, error) {
	return c.GetChapterImageURLs(ctx, mangaID, chapterID)
}

func (c *Client) DownloadImage(ctx context.Context, rawURL string, pageIndex int, writer io.Writer) error {
	return c.downloadImageWithResolver(ctx, func(attempt int, maxAttempts int) string {
		// On the final retry attempt, fall back to the original API URL in case custom CDN nodes are unreachable.
		if attempt > 0 && attempt == maxAttempts-1 {
			return rawURL
		}
		return c.GetStripedCDNURL(rawURL, pageIndex+attempt)
	}, writer)
}

func (c *Client) loginWithAccount(ctx context.Context, username, password string) (string, error) {
	scheme := "https"
	domain := c.getDomain()
	if strings.HasPrefix(domain, "127.0.0.1") || strings.HasPrefix(domain, "localhost") {
		scheme = "http"
	}

	encodedPwd := base64.StdEncoding.EncodeToString([]byte(fmt.Sprintf("%s-%d", password, Salt)))
	loginForm := url.Values{}
	loginForm.Set("username", username)
	loginForm.Set("password", encodedPwd)
	loginForm.Set("salt", strconv.Itoa(Salt))

	loginURL := fmt.Sprintf("%s://%s/api/v3/login", scheme, domain)
	lreq, err := http.NewRequestWithContext(ctx, http.MethodPost, loginURL, strings.NewReader(loginForm.Encode()))
	if err != nil {
		return "", err
	}
	lreq.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	c.defaultHeaders(lreq, "")

	lresp, err := c.httpClient.Do(lreq)
	if err != nil {
		return "", err
	}
	defer drainAndClose(lresp.Body)

	if lresp.StatusCode < 200 || lresp.StatusCode >= 300 {
		return "", fmt.Errorf("login failed: http status %d", lresp.StatusCode)
	}

	var loginBase copyAPIResponse
	if err := json.NewDecoder(lresp.Body).Decode(&loginBase); err != nil {
		return "", err
	}
	if loginBase.Code != 0 && loginBase.Code != 200 {
		return "", fmt.Errorf("login failed (code %d): %s", loginBase.Code, loginBase.Message)
	}

	var loginData struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(loginBase.Results, &loginData); err != nil {
		return "", err
	}

	if loginData.Token == "" {
		return "", fmt.Errorf("login failed: empty token")
	}

	return loginData.Token, nil
}

var (
	idBaseWords = []string{
		"sakura", "miku", "kuro", "shiro", "yuki", "haru", "rin", "sora", "ren",
		"luna", "kaede", "kotori", "asuka", "natsuki", "ayumu", "kaito", "akira",
		"hinata", "kanna", "subaru", "chiyo", "touma", "shiki", "reiko", "shadow",
		"nova", "frost", "pixel", "cloud", "amber", "echo", "silver", "momo",
		"kana", "mio", "tsumugi", "nanami", "hikari", "ayaka", "chika",
	}
	idModifiers = []string{
		"cat", "neko", "fox", "sky", "wind", "moon", "star", "tea", "rain", "leaf",
		"bird", "box", "wolf", "dream", "night",
	}
)

func generateNaturalID() string {
	mode := rand.Intn(100)
	base := idBaseWords[rand.Intn(len(idBaseWords))]

	switch {
	case mode < 45: // 双词连写 + 2-3位数字: e.g. shironeko728
		mod := idModifiers[rand.Intn(len(idModifiers))]
		num := rand.Intn(900) + 100
		return fmt.Sprintf("%s%s%d", base, mod, num)
	case mode < 80: // 单词 + 5-6位随机数字: e.g. haruto829104
		num := rand.Intn(900000) + 100000
		return fmt.Sprintf("%s%d", base, num)
	default: // 年份 + 1-2位数字: e.g. miku20038
		year := rand.Intn(10) + 1998 // 1998 - 2007
		tail := rand.Intn(90) + 10
		return fmt.Sprintf("%s%d%d", base, year, tail)
	}
}

func generateRandomPassword() string {
	const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
	maxIdx := big.NewInt(int64(len(chars)))
	b := make([]byte, 12)
	for i := range b {
		n, err := cryptorand.Int(cryptorand.Reader, maxIdx)
		if err != nil {
			b[i] = chars[rand.Intn(len(chars))]
		} else {
			b[i] = chars[n.Int64()]
		}
	}
	return string(b)
}

func (c *Client) registerAndSaveNewAccount(ctx context.Context) (contracts.CopyMangaAccount, error) {
	scheme := "https"
	domain := c.getDomain()
	if strings.HasPrefix(domain, "127.0.0.1") || strings.HasPrefix(domain, "localhost") {
		scheme = "http"
	}
	regURL := fmt.Sprintf("%s://%s/api/v3/register", scheme, domain)

	var lastErr error
	for attempt := 0; attempt < 3; attempt++ {
		select {
		case <-ctx.Done():
			return contracts.CopyMangaAccount{}, ctx.Err()
		default:
		}

		username := generateNaturalID()
		password := generateRandomPassword()

		form := url.Values{}
		form.Set("username", username)
		form.Set("password", password)
		form.Set("source", "freeSite")

		req, err := http.NewRequestWithContext(ctx, http.MethodPost, regURL, strings.NewReader(form.Encode()))
		if err != nil {
			return contracts.CopyMangaAccount{}, err
		}
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		c.defaultHeaders(req, "")

		resp, err := c.httpClient.Do(req)
		if err != nil {
			lastErr = err
			continue
		}
		statusCode := resp.StatusCode
		drainAndClose(resp.Body)
		if statusCode < 200 || statusCode >= 300 {
			lastErr = fmt.Errorf("register status %d", statusCode)
			continue
		}

		token, err := c.loginWithAccount(ctx, username, password)
		if err != nil {
			lastErr = err
			continue
		}

		storedPassword := password
		if encPwd, encErr := crypto.EncryptPassword(password, crypto.GetMachineID(), username); encErr == nil {
			storedPassword = encPwd
		} else {
			logger.Get().Warn("Failed to encrypt auto-registered CopyManga password for %s: %v", username, encErr)
		}

		acc := contracts.CopyMangaAccount{
			Username:      username,
			Password:      storedPassword,
			Token:         token,
			LimitedAt:     0,
			LastCheckedAt: time.Now().Unix(),
		}

		if st := c.getStore(); st != nil {
			if err := st.SaveCopyMangaAccount(acc); err != nil {
				logger.Get().Warn("Failed to save auto-registered CopyManga account %s: %v", username, err)
			}
		}

		return acc, nil
	}

	if lastErr != nil {
		return contracts.CopyMangaAccount{}, fmt.Errorf("register account failed after 3 attempts: %w", lastErr)
	}
	return contracts.CopyMangaAccount{}, fmt.Errorf("register account failed after 3 attempts")
}

func (c *Client) acquireToken(ctx context.Context) (string, string, error) {
	for loopAttempt := 0; loopAttempt < 5; loopAttempt++ {
		if err := ctx.Err(); err != nil {
			return "", "", err
		}

		c.mu.RLock()
		userToken := c.userConfiguredToken
		userUsername := c.userUsername
		userLimitedAt := c.userLimitedAt
		c.mu.RUnlock()

		now := time.Now().Unix()

		// 1. If personal account is configured, check if its 60s cooldown has passed
		if userToken != "" && (userLimitedAt == 0 || now-userLimitedAt > 60) {
			return userToken, userUsername, nil
		}

		st := c.getStore()
		if st == nil {
			c.mu.RLock()
			tok := c.token
			c.mu.RUnlock()
			return tok, "", nil
		}

		c.accountLock.Lock()
		accounts, err := st.GetCopyMangaAccounts()
		if err != nil {
			c.accountLock.Unlock()
			return "", "", err
		}

		// 1. Find an available account past cooldown
		for _, a := range accounts {
			if now-a.LimitedAt > 60 {
				c.accountLock.Unlock()
				return a.Token, a.Username, nil
			}
		}

		// 2. Pool has fewer than 3 accounts; serialize registration outside accountLock
		if len(accounts) < 3 {
			c.accountLock.Unlock()

			c.registerMu.Lock()

			c.accountLock.Lock()
			accounts, err = st.GetCopyMangaAccounts()
			c.accountLock.Unlock()
			if err != nil {
				c.registerMu.Unlock()
				return "", "", err
			}

			now = time.Now().Unix()
			for _, a := range accounts {
				if a.LimitedAt == 0 || now-a.LimitedAt > 60 {
					c.registerMu.Unlock()
					return a.Token, a.Username, nil
				}
			}

			if len(accounts) < 3 {
				acc, regErr := c.registerAndSaveNewAccount(ctx)
				c.registerMu.Unlock()
				if regErr != nil {
					return "", "", regErr
				}
				return acc.Token, acc.Username, nil
			}

			c.registerMu.Unlock()
			continue
		}

		// 3. All accounts cooling down; compute shortest wait and sleep without holding lock
		var earliestLimitedAt int64
		for _, a := range accounts {
			if earliestLimitedAt == 0 || a.LimitedAt < earliestLimitedAt {
				earliestLimitedAt = a.LimitedAt
			}
		}
		if userToken != "" && userLimitedAt > 0 && (earliestLimitedAt == 0 || userLimitedAt < earliestLimitedAt) {
			earliestLimitedAt = userLimitedAt
		}

		waitTime := time.Duration(60-(now-earliestLimitedAt)+1) * time.Second
		if waitTime < 1*time.Second {
			waitTime = 1 * time.Second
		} else if waitTime > 60*time.Second {
			waitTime = 60 * time.Second
		}
		c.accountLock.Unlock()

		timer := time.NewTimer(waitTime)
		select {
		case <-timer.C:
		case <-ctx.Done():
			timer.Stop()
			return "", "", ctx.Err()
		}
	}

	return "", "", fmt.Errorf("failed to acquire CopyManga token: all accounts rate-limited")
}

func (c *Client) markAccountLimited(username string) {
	now := time.Now().Unix()
	c.mu.Lock()
	if (c.userUsername != "" && c.userUsername == username) || (username == "" && c.userConfiguredToken != "") {
		c.userLimitedAt = now
	}
	c.mu.Unlock()

	if st := c.getStore(); st != nil && username != "" {
		if err := st.UpdateCopyMangaAccountLimited(username, now); err != nil {
			logger.Get().Warn("Failed to mark CopyManga account %s limited: %v", username, err)
		}
	}
}

func (c *Client) lazyRefreshToken(ctx context.Context, username string) (string, error) {
	if username == "" {
		return "", nil
	}

	c.mu.RLock()
	isUserAcc := (c.userUsername != "" && c.userUsername == username)
	encPwd := c.userPasswordEnc
	c.mu.RUnlock()

	if isUserAcc && encPwd != "" {
		machineID := crypto.GetMachineID()
		plainPwd, err := crypto.DecryptPassword(encPwd, machineID, username)
		if err == nil && plainPwd != "" {
			newToken, err := c.loginWithAccount(ctx, username, plainPwd)
			if err == nil && newToken != "" {
				c.mu.Lock()
				c.userConfiguredToken = newToken
				c.token = newToken
				c.mu.Unlock()
				return newToken, nil
			}
		}
	}

	st := c.getStore()
	if st == nil {
		return "", nil
	}
	accounts, err := st.GetCopyMangaAccounts()
	if err != nil {
		return "", err
	}
	for _, a := range accounts {
		if a.Username == username {
			password := a.Password
			machineID := crypto.GetMachineID()
			if decrypted, decErr := crypto.DecryptPassword(password, machineID, username); decErr == nil && decrypted != "" {
				password = decrypted
			}
			newToken, err := c.loginWithAccount(ctx, a.Username, password)
			if err != nil {
				return "", err
			}
			if updErr := st.UpdateCopyMangaAccountToken(username, newToken, time.Now().Unix()); updErr != nil {
				logger.Get().Warn("Failed to persist refreshed CopyManga token for %s: %v", username, updErr)
			}
			return newToken, nil
		}
	}
	return "", fmt.Errorf("account not found: %s", username)
}
