package downloader

import (
	"archive/zip"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"

	"github.com/sakagamijun/panelneko-reader/internal/library"
)

// StreamSaveCBZ saves a list of image byte-producers directly into a .cbz archive atomically.
func StreamSaveCBZ(
	ctx context.Context,
	finalFilePath string,
	xmlMetadata []byte,
	totalPages int,
	fetchImage func(ctx context.Context, pageIndex int, writer io.Writer) error,
	getPageFilename ...func(pageIndex int) string,
) error {
	if ctx == nil {
		ctx = context.Background()
	}
	dir := filepath.Dir(finalFilePath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return fmt.Errorf("create output dir: %w", err)
	}

	tmpFile, err := os.CreateTemp(dir, ".panelneko-cbz-*.tmp")
	if err != nil {
		return fmt.Errorf("create tmp cbz: %w", err)
	}
	tmpPath := tmpFile.Name()

	closed := false
	success := false
	defer func() {
		if !closed {
			_ = tmpFile.Close()
		}
		if !success {
			_ = os.Remove(tmpPath)
		}
	}()

	zipWriter := zip.NewWriter(tmpFile)

	// Write ComicInfo.xml if available (Deflate is effective for XML text)
	if len(xmlMetadata) > 0 {
		metaEntry, err := zipWriter.Create("ComicInfo.xml")
		if err != nil {
			return fmt.Errorf("create ComicInfo.xml entry: %w", err)
		}
		if _, err := metaEntry.Write(xmlMetadata); err != nil {
			return fmt.Errorf("write ComicInfo.xml entry: %w", err)
		}
	}

	// Write images sequentially into zip using Store (images are already compressed)
	for i := 0; i < totalPages; i++ {
		if err := ctx.Err(); err != nil {
			return err
		}

		entryName := fmt.Sprintf("%03d.webp", i+1)
		if len(getPageFilename) > 0 && getPageFilename[0] != nil {
			if customName := getPageFilename[0](i); customName != "" {
				entryName = customName
			}
		}
		entryWriter, err := zipWriter.CreateHeader(&zip.FileHeader{
			Name:   entryName,
			Method: zip.Store,
		})
		if err != nil {
			return fmt.Errorf("create zip entry %s: %w", entryName, err)
		}

		err = fetchImage(ctx, i, entryWriter)
		if err != nil {
			return fmt.Errorf("fetch page %d: %w", i+1, err)
		}
	}

	if err := zipWriter.Close(); err != nil {
		return fmt.Errorf("close zip writer: %w", err)
	}

	if err := tmpFile.Sync(); err != nil {
		return fmt.Errorf("sync tmp file: %w", err)
	}
	closed = true
	if err := tmpFile.Close(); err != nil {
		return fmt.Errorf("close tmp file: %w", err)
	}

	// Evict any cached open handle before replacing an existing CBZ (prevents Windows sharing violations).
	library.EvictArchive(finalFilePath)

	if err := os.Rename(tmpPath, finalFilePath); err != nil {
		return fmt.Errorf("rename tmp to cbz: %w", err)
	}

	success = true
	return nil
}
