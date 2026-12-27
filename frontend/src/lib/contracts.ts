import * as BindingsEvents from "@bindings/events";
import type * as Models from "@bindings/github.com/sakagamijun/panelneko-reader/internal/contracts/models";

// Convert Wails-generated nominal string enums (which include Go's $zero = "")
// into exact string literal unions while preserving Go struct shapes 1:1.
type EnumValues<T extends string> = Exclude<`${T}`, "">;

type PlainModel<T> = T extends Array<infer U>
  ? Array<PlainModel<U>>
  : T extends string
  ? EnumValues<T>
  : T extends object
  ? { [K in keyof T]: PlainModel<T[K]> }
  : T;

export type Locale = "zh-CN" | "en" | "ja";
export type LocaleMode = EnumValues<Models.LocaleMode>;
export type ThemeMode = EnumValues<Models.ThemeMode>;
export type ReaderDirection = EnumValues<Models.ReaderDirection>;
export type ReaderSpreadMode = EnumValues<Models.ReaderSpreadMode>;
export type ReaderFitMode = EnumValues<Models.ReaderFitMode>;
export type ReaderFilter = EnumValues<Models.ReaderFilter>;
export type ReaderSideClickMode = EnumValues<Models.ReaderSideClickMode>;
export type ThumbnailQuality = EnumValues<Models.ThumbnailQuality>;
export type SourceType = EnumValues<Models.SourceType>;
export type SourceStatus = EnumValues<Models.SourceStatus>;
export type DownloadTaskStatus = EnumValues<Models.DownloadTaskStatus>;

export type LibrarySource = PlainModel<Models.LibrarySource>;
export type DownloaderSettings = PlainModel<Models.DownloaderSettings>;
export type AppSettings = PlainModel<Models.AppSettings>;
export type AppVersionInfo = PlainModel<Models.AppVersionInfo>;
export type OnlineMangaItem = PlainModel<Models.OnlineMangaItem>;
export type OnlineMangaChapter = PlainModel<Models.OnlineMangaChapter>;
export type OnlineSearchResult = PlainModel<Models.OnlineSearchResult>;
export type DownloadTask = PlainModel<Models.DownloadTask>;
export type DownloadProgress = PlainModel<Models.DownloadProgress>;
export type CreateDownloadTaskInput = PlainModel<Models.CreateDownloadTaskInput>;
export type MangaOnlineLink = PlainModel<Models.MangaOnlineLink>;
export type MangaLinkPreviewInput = PlainModel<Models.MangaLinkPreviewInput>;
export type MangaLinkPreviewItem = PlainModel<Models.MangaLinkPreviewItem>;
export type LibraryManga = PlainModel<Models.LibraryManga>;
export type ReaderManifest = PlainModel<Models.ReaderManifest>;
export type ReaderChapter = PlainModel<Models.ReaderChapter>;
export type ReaderPage = PlainModel<Models.ReaderPage>;
export type ReaderProgress = PlainModel<Models.ReaderProgress>;
export type UpdateCheckResult = PlainModel<Models.UpdateCheckResult>;
export type FollowedUpdateCheckProgress = PlainModel<Models.FollowedUpdateCheckProgress>;
export type DroppedSourcesResult = PlainModel<Models.DroppedSourcesResult>;
export type CopyMangaLoginResult = PlainModel<Models.CopyMangaLoginResult>;
export type DevInfo = PlainModel<Models.DevInfo>;
export type CopyMangaAccount = PlainModel<Models.CopyMangaAccount>;
export type CopyMangaAccountInput = PlainModel<Models.CopyMangaAccountInput>;
export type CopyMangaAccountImportResult = PlainModel<Models.CopyMangaAccountImportResult>;

export const EVENTS = {
  SETTINGS_UPDATED: BindingsEvents.SettingsUpdated,
  THEME_RESOLVED: BindingsEvents.ThemeResolved,
  LIBRARY_UPDATED: BindingsEvents.LibraryUpdated,
  FILES_DROPPED: BindingsEvents.FilesDropped,
  DOWNLOAD_PROGRESS: BindingsEvents.DownloadProgress,
  DOWNLOAD_TASKS_UPDATED: BindingsEvents.DownloadTasksUpdated,
  FOLLOWED_UPDATE_CHECK_PROGRESS: BindingsEvents.FollowedUpdateCheckProgress,
} as const;
