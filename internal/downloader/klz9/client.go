package klz9

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sakagamijun/panelneko-reader/internal/contracts"
	"github.com/sakagamijun/panelneko-reader/internal/logger"
	"github.com/sakagamijun/panelneko-reader/internal/store"
	"golang.org/x/net/html"
	"golang.org/x/sync/singleflight"
)

const (
	SiteName              = "klz9"
	DefaultBaseURL        = "https://klz9.com"
	UserAgent             = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36 PanelNeko/1.0"
	DefaultSecret         = "KL9K40zaSyC9K40vOMLLbEcepIFBhUKXwELqxlwTEF"
	maxBundleTextBytes    = 20 * 1024 * 1024 // 20 MiB
	maxImageDownloadBytes = 50 * 1024 * 1024 // 50 MiB
	maxPooledPageBufCap   = 2 * 1024 * 1024  // 2 MiB
	maxDrainResponseBytes = 64 * 1024
)

type authError struct {
	statusCode int
}

func (e authError) Error() string {
	return fmt.Sprintf("auth failure status %d", e.statusCode)
}

var (
	apiBaseRe        = regexp.MustCompile(`apiUrl:"([^"]+)"`)
	secretReDirect   = regexp.MustCompile(`const\s+rr\s*=\s*"([^"]+)"`)
	secretReAnchor   = regexp.MustCompile(`\$\{t\}\.([a-zA-Z0-9_$]+)`)
	ignoreListRe     = regexp.MustCompile(`a=a\.filter\(i=>!\[(.*?)\]\.includes\(i\)\)\.map`)
	rewriteSegmentRe = regexp.MustCompile(`\.replace\("([^"]+)","([^"]+)"\)`)
)

type Client struct {
	store         *store.SQLiteStore
	httpClient    *http.Client
	baseURL       string
	mu            sync.RWMutex
	cached        *contracts.SiteProfile
	profileStale  bool
	profileFlight singleflight.Group
}

var _ contracts.MangaProvider = (*Client)(nil)

func NewClient(store *store.SQLiteStore, baseURL string, timeoutSeconds int) *Client {
	if baseURL == "" {
		baseURL = DefaultBaseURL
	}
	baseURL = strings.TrimRight(baseURL, "/")

	if timeoutSeconds <= 0 {
		timeoutSeconds = 30
	}

	return &Client{
		store: store,
		httpClient: &http.Client{
			Timeout: time.Duration(timeoutSeconds) * time.Second,
		},
		baseURL: baseURL,
	}
}

func (c *Client) SetBaseURL(baseURL string) {
	if baseURL == "" {
		baseURL = DefaultBaseURL
	}
	baseURL = strings.TrimRight(baseURL, "/")

	c.mu.Lock()
	defer c.mu.Unlock()
	if c.baseURL == baseURL {
		return
	}
	c.baseURL = baseURL
	c.cached = nil
	c.profileStale = true
}

func (c *Client) getBaseURL() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.baseURL
}

func profileMatchesBaseURL(profile contracts.SiteProfile, baseURL string) bool {
	if profile.APIBase == "" {
		return false
	}
	baseParsed, err1 := url.Parse(baseURL)
	apiParsed, err2 := url.Parse(profile.APIBase)
	if err1 != nil || err2 != nil || baseParsed.Host == "" || apiParsed.Host == "" {
		return true
	}
	return strings.EqualFold(baseParsed.Host, apiParsed.Host) ||
		strings.HasSuffix(strings.ToLower(apiParsed.Host), "."+strings.ToLower(baseParsed.Host))
}

func (c *Client) GetProfile(ctx context.Context, forceRefresh bool) (contracts.SiteProfile, error) {
	c.mu.RLock()
	baseURL := c.baseURL
	if !forceRefresh && !c.profileStale && c.cached != nil && c.cached.APIBase != "" && c.cached.SignatureSecret != "" {
		p := *c.cached
		c.mu.RUnlock()
		return p, nil
	}
	stale := forceRefresh || c.profileStale
	c.mu.RUnlock()

	if !stale && c.store != nil {
		if p, found, err := c.store.GetLatestSiteProfile(SiteName); err == nil && found &&
			p.APIBase != "" && p.SignatureSecret != "" && profileMatchesBaseURL(p, baseURL) {
			c.mu.Lock()
			if c.baseURL == baseURL && !c.profileStale {
				c.cached = &p
			}
			c.mu.Unlock()
			return p, nil
		}
	}

	flightKey := baseURL
	if forceRefresh {
		flightKey += ":refresh"
	}

	resCh := c.profileFlight.DoChan(flightKey, func() (any, error) {
		profile, err := c.fetchAndExtractProfile(ctx, baseURL)
		if err != nil {
			c.mu.RLock()
			existing := c.cached
			c.mu.RUnlock()
			if existing != nil {
				return *existing, nil
			}
			// Return an ephemeral fallback without persisting to SQLite so transient errors never poison cache.
			return contracts.SiteProfile{
				Site:            SiteName,
				APIBase:         baseURL + "/api",
				SignatureSecret: DefaultSecret,
				SignatureMode:   `sha256(ts + "." + secret)`,
				ExtractedAt:     time.Now().UTC().Format(time.RFC3339),
			}, nil
		}

		if c.store != nil {
			if saveErr := c.store.SaveSiteProfile(profile); saveErr != nil {
				logger.Get().Warn("Failed to persist klz9 site profile: %v", saveErr)
			}
		}

		c.mu.Lock()
		if c.baseURL == baseURL {
			c.cached = &profile
			c.profileStale = false
		}
		c.mu.Unlock()
		return profile, nil
	})

	select {
	case <-ctx.Done():
		return contracts.SiteProfile{}, ctx.Err()
	case res := <-resCh:
		if res.Err != nil {
			return contracts.SiteProfile{}, res.Err
		}
		return res.Val.(contracts.SiteProfile), nil
	}
}

func (c *Client) fetchAndExtractProfile(ctx context.Context, baseURL string) (contracts.SiteProfile, error) {
	htmlContent, err := c.fetchText(ctx, baseURL)
	if err != nil {
		return contracts.SiteProfile{}, fmt.Errorf("fetch homepage %s: %w", baseURL, err)
	}

	bundleURL, bundleHash, err := extractBundleURLFromHTML(baseURL, htmlContent)
	if err != nil {
		return contracts.SiteProfile{}, err
	}

	bundleContent, err := c.fetchText(ctx, bundleURL)
	if err != nil {
		return contracts.SiteProfile{}, fmt.Errorf("fetch bundle %s: %w", bundleURL, err)
	}

	profile := extractSiteProfile(bundleURL, bundleHash, bundleContent, baseURL)
	return profile, nil
}

func resolveScriptURL(pageURL *url.URL, rawRef string) (string, string, error) {
	ref, err := url.Parse(strings.TrimSpace(rawRef))
	if err != nil {
		return "", "", fmt.Errorf("parse bundle url %q: %w", rawRef, err)
	}
	resolved := pageURL.ResolveReference(ref)
	return resolved.String(), path.Base(resolved.Path), nil
}

func extractBundleURLFromHTML(baseURLStr string, htmlContent string) (string, string, error) {
	pageURL, err := url.Parse(baseURLStr)
	if err != nil {
		return "", "", fmt.Errorf("parse base url: %w", err)
	}

	root, err := html.Parse(strings.NewReader(htmlContent))
	if err == nil {
		var walk func(*html.Node) string
		walk = func(node *html.Node) string {
			if node.Type == html.ElementNode && node.Data == "script" {
				for _, attribute := range node.Attr {
					if attribute.Key == "src" && (strings.Contains(attribute.Val, "/assets/index-") || strings.Contains(attribute.Val, "/assets/main-")) && strings.Contains(attribute.Val, ".js") {
						return attribute.Val
					}
				}
			}
			for child := node.FirstChild; child != nil; child = child.NextSibling {
				if match := walk(child); match != "" {
					return match
				}
			}
			return ""
		}

		if match := walk(root); match != "" {
			return resolveScriptURL(pageURL, match)
		}
	}

	re := regexp.MustCompile(`/assets/(?:index|main)-[^"']+\.js`)
	if match := re.FindString(htmlContent); match != "" {
		return resolveScriptURL(pageURL, match)
	}

	return "", "", fmt.Errorf("unable to locate main bundle script in html")
}

func extractSiteProfile(bundleURL, bundleHash, bundleContent, fallbackBase string) contracts.SiteProfile {
	apiBase := ""
	if m := apiBaseRe.FindStringSubmatch(bundleContent); len(m) > 1 {
		apiBase = m[1]
	}
	if apiBase == "" {
		apiBase = strings.TrimRight(fallbackBase, "/") + "/api"
	}

	secret := ""
	if m := secretReDirect.FindStringSubmatch(bundleContent); len(m) > 1 {
		secret = m[1]
	}

	if secret == "" {
		if anchorMatch := secretReAnchor.FindStringSubmatch(bundleContent); len(anchorMatch) > 1 {
			varName := anchorMatch[1]
			varRe := regexp.MustCompile(fmt.Sprintf(`const\s+%s\s*=\s*"([^"]+)"`, regexp.QuoteMeta(varName)))
			if vm := varRe.FindStringSubmatch(bundleContent); len(vm) > 1 {
				secret = vm[1]
			}
		}
	}

	if secret == "" {
		secret = DefaultSecret
	}

	rewriteMap := extractRewriteMap(bundleContent)
	ignoreURLs := extractIgnoreURLs(bundleContent)

	return contracts.SiteProfile{
		Site:             SiteName,
		BundleURL:        bundleURL,
		BundleHash:       bundleHash,
		APIBase:          apiBase,
		SignatureSecret:  secret,
		SignatureMode:    "sha256(ts + \".\" + secret)",
		ImageHostRewrite: rewriteMap,
		IgnorePageURLs:   ignoreURLs,
		ExtractedAt:      time.Now().UTC().Format(time.RFC3339),
	}
}

func extractRewriteMap(bundleContent string) map[string]string {
	start := strings.Index(bundleContent, `Array.isArray(t.pages)?a=t.pages`)
	if start < 0 {
		return nil
	}
	end := strings.Index(bundleContent[start:], `const s=t.last_update`)
	if end < 0 {
		return nil
	}
	rewriteSegment := bundleContent[start : start+end]

	pairs := rewriteSegmentRe.FindAllStringSubmatch(rewriteSegment, -1)
	if len(pairs) == 0 {
		return nil
	}

	raw := make(map[string]string)
	order := make([]string, 0, len(pairs))
	for _, pair := range pairs {
		if len(pair) < 3 {
			continue
		}
		raw[pair[1]] = pair[2]
		order = append(order, pair[1])
	}

	resolve := func(source string) string {
		seen := map[string]struct{}{}
		current := source
		target, ok := raw[current]
		for ok {
			if _, exists := seen[current]; exists {
				return target
			}
			seen[current] = struct{}{}
			next, nextExists := raw[target]
			if !nextExists {
				return target
			}
			current = target
			target = next
			ok = true
		}
		return raw[source]
	}

	finalMap := make(map[string]string, len(raw))
	for _, source := range order {
		finalMap[source] = resolve(source)
	}
	return finalMap
}

func extractIgnoreURLs(bundleContent string) []string {
	match := ignoreListRe.FindStringSubmatch(bundleContent)
	if len(match) < 2 {
		return nil
	}

	var ignore []string
	for _, item := range strings.Split(match[1], ",") {
		trimmed := strings.Trim(item, `"' `)
		if trimmed != "" {
			ignore = append(ignore, trimmed)
		}
	}
	return ignore
}

func (c *Client) fetchText(ctx context.Context, rawURL string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", UserAgent)
	req.Header.Set("Accept", "text/html,application/javascript,application/json;q=0.9,*/*;q=0.8")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxDrainResponseBytes))
		return "", fmt.Errorf("http %d for %s", resp.StatusCode, rawURL)
	}

	data, err := io.ReadAll(io.LimitReader(resp.Body, maxBundleTextBytes+1))
	if err != nil {
		return "", err
	}
	if len(data) > maxBundleTextBytes {
		return "", fmt.Errorf("response exceeds maximum size for %s", rawURL)
	}
	return string(data), nil
}

func (c *Client) fetchSignedJSON(ctx context.Context, endpoint string) (map[string]any, error) {
	profile, err := c.GetProfile(ctx, false)
	if err != nil {
		return nil, err
	}

	payload, err := c.doSignedRequest(ctx, profile, endpoint)
	if err != nil && isAuthOrSignError(err) {
		refreshedProfile, refreshErr := c.GetProfile(ctx, true)
		if refreshErr == nil {
			return c.doSignedRequest(ctx, refreshedProfile, endpoint)
		}
	}
	return payload, err
}

func (c *Client) doSignedRequest(ctx context.Context, profile contracts.SiteProfile, endpoint string) (map[string]any, error) {
	reqURL := strings.TrimRight(profile.APIBase, "/") + endpoint
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, reqURL, nil)
	if err != nil {
		return nil, err
	}

	ts := strconv.FormatInt(time.Now().Unix(), 10)
	sig := calculateSignature(ts, profile.SignatureSecret)

	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", UserAgent)
	req.Header.Set("Referer", c.getBaseURL())
	req.Header.Set("x-client-ts", ts)
	req.Header.Set("x-client-sig", sig)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxDrainResponseBytes))
		_ = resp.Body.Close()
	}()

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, authError{statusCode: resp.StatusCode}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("http %d for %s", resp.StatusCode, reqURL)
	}

	var data map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		return nil, fmt.Errorf("decode json: %w", err)
	}
	return data, nil
}

func calculateSignature(timestamp, secret string) string {
	sum := sha256.Sum256([]byte(timestamp + "." + secret))
	return hex.EncodeToString(sum[:])
}

func isAuthOrSignError(err error) bool {
	if err == nil {
		return false
	}
	var ae authError
	return errors.As(err, &ae)
}

func (c *Client) SearchManga(ctx context.Context, query string, page int, limit int) (contracts.OnlineSearchResult, error) {
	if page <= 0 {
		page = 1
	}
	if limit <= 0 {
		limit = 20
	}

	query = strings.TrimSpace(query)
	endpoint := fmt.Sprintf("/manga/list?page=%d&limit=%d&search=%s", page, limit, url.QueryEscape(query))

	payload, err := c.fetchSignedJSON(ctx, endpoint)
	if err != nil {
		return contracts.OnlineSearchResult{}, err
	}

	rawItems, _ := payload["items"].([]any)
	totalPages := 1
	if tp, ok := payload["totalPages"].(float64); ok && tp > 0 {
		totalPages = int(tp)
	}
	totalItems := len(rawItems)
	if ti, ok := payload["totalItems"].(float64); ok && ti > 0 {
		totalItems = int(ti)
	}

	items := make([]contracts.OnlineMangaItem, 0, len(rawItems))
	for _, raw := range rawItems {
		itemMap, ok := raw.(map[string]any)
		if !ok {
			continue
		}

		id := getString(itemMap, "slug", "id", "_id")
		title := getString(itemMap, "name", "title", "mangaTitle")
		if title == "" {
			title = id
		}
		author := getString(itemMap, "author", "authorName")
		coverURL := getString(itemMap, "thumbnail", "cover", "image")
		status := getString(itemMap, "status")
		desc := getString(itemMap, "description", "summary")
		updateTime := getString(itemMap, "updatedAt", "last_update", "createdAt")

		items = append(items, contracts.OnlineMangaItem{
			ID:          id,
			Source:      SiteName,
			Title:       title,
			Author:      author,
			CoverURL:    coverURL,
			Status:      status,
			Description: desc,
			UpdateTime:  updateTime,
		})
	}

	return contracts.OnlineSearchResult{
		Items:      items,
		TotalItems: totalItems,
		Page:       page,
		TotalPages: totalPages,
	}, nil
}

func (c *Client) GetMangaChapters(ctx context.Context, slug string) ([]contracts.OnlineMangaChapter, error) {
	endpoint := "/manga/slug/" + url.PathEscape(slug)
	payload, err := c.fetchSignedJSON(ctx, endpoint)
	if err != nil {
		return nil, err
	}

	chaptersRaw, _ := payload["chapters"].([]any)
	chapters := make([]contracts.OnlineMangaChapter, 0, len(chaptersRaw))

	for _, raw := range chaptersRaw {
		chMap, ok := raw.(map[string]any)
		if !ok {
			continue
		}

		id := getString(chMap, "id", "_id", "chapterId")
		title := getString(chMap, "name", "title", "chapterName")
		num := getFloat(chMap, "chapter", "number", "chapterNumber")
		date := getString(chMap, "date", "updatedAt", "releaseDate")

		if title == "" {
			title = fmt.Sprintf("Chapter %.1f", num)
			title = strings.TrimSuffix(title, ".0")
		}

		chapters = append(chapters, contracts.OnlineMangaChapter{
			ID:          id,
			MangaID:     slug,
			Source:      SiteName,
			Title:       title,
			Number:      num,
			ReleaseDate: date,
		})
	}

	sort.SliceStable(chapters, func(i, j int) bool {
		return chapters[i].Number > chapters[j].Number
	})

	return chapters, nil
}

var directImageClient = &http.Client{
	Timeout: 60 * time.Second,
	Transport: &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		MaxIdleConns:          100,
		MaxIdleConnsPerHost:   20,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
	},
}

var directImageBackoffs = []time.Duration{15 * time.Second, 30 * time.Second}

var bufferPool = sync.Pool{
	New: func() any {
		b := make([]byte, 64*1024)
		return &b
	},
}

var pageBufferPool = sync.Pool{
	New: func() any {
		b := make([]byte, 0, 256*1024)
		return bytes.NewBuffer(b)
	},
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

func (c *Client) ID() string {
	return SiteName
}

func (c *Client) ComicWebURL(mangaID string) string {
	base := strings.TrimRight(c.getBaseURL(), "/")
	if base == "" {
		base = DefaultBaseURL
	}
	return fmt.Sprintf("%s/%s", base, mangaID)
}

func (c *Client) GetMangaGroups(ctx context.Context, mangaID string) ([]string, error) {
	return nil, nil
}

func (c *Client) DownloadImage(ctx context.Context, imgURL string, _ int, w io.Writer) error {
	maxAttempts := len(directImageBackoffs) + 1
	var lastErr error
	for attempt := 0; attempt < maxAttempts; attempt++ {
		if attempt > 0 {
			backoff := directImageBackoffs[attempt-1]
			timer := time.NewTimer(backoff)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
			}
		}

		req, err := http.NewRequestWithContext(ctx, http.MethodGet, imgURL, nil)
		if err != nil {
			return err
		}
		req.Header.Set("User-Agent", "Mozilla/5.0 PanelNeko/1.0")
		referer := c.getBaseURL()
		if referer == "" {
			referer = DefaultBaseURL + "/"
		}
		if !strings.HasSuffix(referer, "/") {
			referer += "/"
		}
		req.Header.Set("Referer", referer)

		resp, err := directImageClient.Do(req)
		if err != nil {
			lastErr = err
			continue
		}

		if resp.StatusCode == http.StatusNotFound {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxDrainResponseBytes))
			_ = resp.Body.Close()
			return fmt.Errorf("direct image not found (404): %s", imgURL)
		}

		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxDrainResponseBytes))
			_ = resp.Body.Close()
			lastErr = fmt.Errorf("direct image status %d", resp.StatusCode)
			continue
		}

		pageBuf := pageBufferPool.Get().(*bytes.Buffer)
		pageBuf.Reset()

		buf := bufferPool.Get().(*[]byte)
		written, err := io.CopyBuffer(pageBuf, io.LimitReader(resp.Body, maxImageDownloadBytes+1), *buf)
		bufferPool.Put(buf)
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, maxDrainResponseBytes))
		_ = resp.Body.Close()

		if err != nil {
			putPageBuffer(pageBuf)
			lastErr = err
			continue
		}
		if written > maxImageDownloadBytes {
			putPageBuffer(pageBuf)
			return fmt.Errorf("direct image exceeds maximum size (%d bytes): %s", maxImageDownloadBytes, imgURL)
		}

		_, err = pageBuf.WriteTo(w)
		putPageBuffer(pageBuf)
		if err != nil {
			return err
		}

		return nil
	}
	return fmt.Errorf("direct image failed after %d attempts: %w", maxAttempts, lastErr)
}

func (c *Client) GetChapterPages(ctx context.Context, mangaID string, chapterID string) ([]string, error) {
	chapterID = strings.TrimSpace(chapterID)
	if chapterID == "" {
		return nil, fmt.Errorf("empty chapter id")
	}

	profile, err := c.GetProfile(ctx, false)
	if err != nil {
		return nil, err
	}

	endpoint := "/chapter/" + url.PathEscape(chapterID)
	payload, err := c.fetchSignedJSON(ctx, endpoint)
	if err != nil {
		return nil, err
	}

	rawURLs := extractPageURLsFromPayload(payload)
	if len(rawURLs) == 0 {
		return nil, fmt.Errorf("no page urls found for chapter %s", chapterID)
	}

	ignoreMap := make(map[string]bool, len(profile.IgnorePageURLs))
	for _, ign := range profile.IgnorePageURLs {
		ignoreMap[ign] = true
	}

	rewriteKeys := make([]string, 0, len(profile.ImageHostRewrite))
	for orig := range profile.ImageHostRewrite {
		if orig != "http://" {
			rewriteKeys = append(rewriteKeys, orig)
		}
	}
	sort.Strings(rewriteKeys)

	pages := make([]string, 0, len(rawURLs))
	for _, rawURL := range rawURLs {
		if rawURL == "" || ignoreMap[rawURL] {
			continue
		}

		pageURL := rawURL
		if strings.HasPrefix(pageURL, "http://") {
			pageURL = "https://" + strings.TrimPrefix(pageURL, "http://")
		}

		for _, orig := range rewriteKeys {
			target := profile.ImageHostRewrite[orig]
			if strings.Contains(pageURL, orig) {
				pageURL = strings.ReplaceAll(pageURL, orig, target)
			}
		}
		pages = append(pages, pageURL)
	}

	return pages, nil
}

func extractPageURLsFromPayload(payload map[string]any) []string {
	if payload == nil {
		return nil
	}

	// 1. Try "pages" array
	if pagesRaw, ok := payload["pages"].([]any); ok && len(pagesRaw) > 0 {
		var list []string
		for _, raw := range pagesRaw {
			if s, ok := raw.(string); ok && strings.TrimSpace(s) != "" {
				list = append(list, strings.TrimSpace(s))
			}
		}
		if len(list) > 0 {
			return list
		}
	}

	// 2. Try "content" array
	if contentRaw, ok := payload["content"].([]any); ok && len(contentRaw) > 0 {
		var list []string
		for _, raw := range contentRaw {
			if s, ok := raw.(string); ok && strings.TrimSpace(s) != "" {
				list = append(list, strings.TrimSpace(s))
			}
		}
		if len(list) > 0 {
			return list
		}
	}

	// 3. Try "content" string (can be newline-delimited URLs or JSON string)
	contentStr := getString(payload, "content")
	if contentStr != "" {
		trimmed := strings.TrimSpace(contentStr)
		if strings.HasPrefix(trimmed, "[") {
			var parsed []string
			if err := json.Unmarshal([]byte(trimmed), &parsed); err == nil && len(parsed) > 0 {
				return parsed
			}
		}

		lines := strings.FieldsFunc(contentStr, func(r rune) bool {
			return r == '\n' || r == '\r'
		})
		var list []string
		for _, line := range lines {
			u := strings.TrimSpace(line)
			if strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://") {
				list = append(list, u)
			}
		}
		if len(list) > 0 {
			return list
		}
	}

	return nil
}

func getString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if val, ok := m[k]; ok && val != nil {
			switch v := val.(type) {
			case string:
				if s := strings.TrimSpace(v); s != "" {
					return s
				}
			case float64:
				if v == float64(int64(v)) {
					return strconv.FormatInt(int64(v), 10)
				}
				return strconv.FormatFloat(v, 'f', -1, 64)
			case float32:
				if v == float32(int64(v)) {
					return strconv.FormatInt(int64(v), 10)
				}
				return strconv.FormatFloat(float64(v), 'f', -1, 32)
			case int:
				return strconv.Itoa(v)
			case int64:
				return strconv.FormatInt(v, 10)
			case json.Number:
				if s := strings.TrimSpace(v.String()); s != "" {
					return s
				}
			}
		}
	}
	return ""
}

func getFloat(m map[string]any, keys ...string) float64 {
	for _, k := range keys {
		if val, ok := m[k]; ok && val != nil {
			switch v := val.(type) {
			case float64:
				return v
			case float32:
				return float64(v)
			case int:
				return float64(v)
			case int64:
				return float64(v)
			case json.Number:
				if f, err := v.Float64(); err == nil {
					return f
				}
			case string:
				if f, err := strconv.ParseFloat(strings.TrimSpace(v), 64); err == nil {
					return f
				}
			}
		}
	}
	return 0
}
