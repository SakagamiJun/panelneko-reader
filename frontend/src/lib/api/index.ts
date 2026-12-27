import * as App from "@bindings/github.com/sakagamijun/panelneko-reader/app";
import * as Models from "@bindings/github.com/sakagamijun/panelneko-reader/internal/contracts/models";
import { Browser, Dialogs, Events } from "@wailsio/runtime";
import { i18n } from "@/lib/i18n";
import { isWailsEnvironment } from "@/lib/runtime";
import type {
  AppSettings,
  AppVersionInfo,
  CopyMangaAccount,
  CopyMangaAccountImportResult,
  CopyMangaAccountInput,
  CopyMangaLoginResult,
  CreateDownloadTaskInput,
  DevInfo,
  DownloadProgress,
  DownloadTask,
  DroppedSourcesResult,
  FollowedUpdateCheckProgress,
  LibraryManga,
  LibrarySource,
  MangaLinkPreviewInput,
  MangaLinkPreviewItem,
  MangaOnlineLink,
  OnlineMangaChapter,
  OnlineMangaItem,
  OnlineSearchResult,
  ReaderManifest,
  ReaderProgress,
  UpdateCheckResult,
} from "@/lib/contracts";

export interface SelectDirectoryOptions {
  title?: string;
  defaultDirectory?: string;
}

function normalizeManifest(manifest: Models.ReaderManifest): ReaderManifest {
  const chapters = (manifest.chapters ?? []).map((ch) => ({
    ...ch,
    pages: ch.pages ?? [],
  }));
  return {
    ...manifest,
    chapters,
  };
}

export const appAdapter = {
  async getSettings(): Promise<AppSettings> {
    return (await App.GetSettings()) as unknown as AppSettings;
  },

  async updateSettings(input: AppSettings): Promise<AppSettings> {
    return (await App.UpdateSettings(Models.AppSettings.createFrom(input))) as unknown as AppSettings;
  },

  async listLibraryManga(): Promise<LibraryManga[]> {
    return (await App.ListLibraryManga()) ?? [];
  },

  async scanLibrary(): Promise<LibraryManga[]> {
    return (await App.ScanLibrary()) ?? [];
  },

  async getReaderManifest(mangaID: string): Promise<ReaderManifest> {
    return normalizeManifest(await App.GetReaderManifest(mangaID));
  },

  async getReaderProgress(mangaID: string): Promise<ReaderProgress> {
    return await App.GetReaderProgress(mangaID);
  },

  async updateReaderProgress(input: ReaderProgress): Promise<ReaderProgress> {
    return await App.UpdateReaderProgress(Models.ReaderProgress.createFrom(input));
  },

  async getAppVersion(): Promise<AppVersionInfo> {
    return await App.GetAppVersion();
  },

  async selectDirectory(options?: SelectDirectoryOptions): Promise<string> {
    if (!isWailsEnvironment()) {
      return "";
    }
    const selected = await Dialogs.OpenFile({
      CanChooseDirectories: true,
      CanChooseFiles: true,
      CanCreateDirectories: true,
      Title: options?.title || i18n.t("library.openFileOrFolder"),
      Directory: options?.defaultDirectory || undefined,
    });
    return selected || "";
  },

  async togglePin(mangaID: string): Promise<boolean> {
    return (await App.TogglePin(mangaID)) ?? false;
  },

  async toggleCollection(mangaID: string): Promise<boolean> {
    return (await App.ToggleCollection(mangaID)) ?? false;
  },

  async openDirectory(mangaID: string): Promise<void> {
    await App.OpenDirectory(mangaID);
  },

  async checkForUpdates(): Promise<UpdateCheckResult> {
    return await App.CheckForUpdates();
  },

  async openURL(url: string): Promise<void> {
    if (isWailsEnvironment()) {
      await Browser.OpenURL(url);
      return;
    }
    window.open(url, "_blank", "noopener,noreferrer");
  },

  async getThumbnailCacheSize(): Promise<number> {
    return (await App.GetThumbnailCacheSize()) ?? 0;
  },

  async clearThumbnailCache(): Promise<void> {
    await App.ClearThumbnailCache();
  },

  async addLibrarySource(source: LibrarySource): Promise<AppSettings> {
    return (await App.AddLibrarySource(Models.LibrarySource.createFrom(source))) as unknown as AppSettings;
  },

  async addDroppedSources(paths: string[]): Promise<DroppedSourcesResult> {
    const res = await App.AddDroppedSources(paths);
    return { ...res, addedPaths: res.addedPaths ?? [] };
  },

  async removeLibrarySource(sourceID: string): Promise<AppSettings> {
    return (await App.RemoveLibrarySource(sourceID)) as unknown as AppSettings;
  },

  async updateLibrarySource(source: LibrarySource): Promise<AppSettings> {
    return (await App.UpdateLibrarySource(Models.LibrarySource.createFrom(source))) as unknown as AppSettings;
  },

  async relocateLibrarySource(sourceID: string, newPath: string): Promise<AppSettings> {
    return (await App.RelocateLibrarySource(sourceID, newPath)) as unknown as AppSettings;
  },

  async rescanSource(sourceID: string): Promise<void> {
    await App.RescanSource(sourceID);
  },

  async searchOnlineManga(source: string, query: string, page = 1, limit = 20): Promise<OnlineSearchResult> {
    const res = await App.SearchOnlineManga(source, query, page, limit);
    return { ...res, items: res.items ?? [] };
  },

  async getOnlineMangaChapters(source: string, mangaID: string, mangaTitle = ""): Promise<OnlineMangaChapter[]> {
    return (await App.GetOnlineMangaChapters(source, mangaID, mangaTitle)) ?? [];
  },

  async getOnlineMangaGroups(source: string, mangaID: string): Promise<string[]> {
    return (await App.GetOnlineMangaGroups(source, mangaID)) ?? [];
  },

  async createDownloadTasks(inputs: CreateDownloadTaskInput[]): Promise<DownloadTask[]> {
    const payload = inputs.map((item) => Models.CreateDownloadTaskInput.createFrom(item));
    return ((await App.CreateDownloadTasks(payload)) ?? []) as unknown as DownloadTask[];
  },

  async pauseDownloadTask(taskID: string): Promise<void> {
    await App.PauseDownloadTask(taskID);
  },

  async resumeDownloadTask(taskID: string): Promise<void> {
    await App.ResumeDownloadTask(taskID);
  },

  async cancelDownloadTask(taskID: string): Promise<void> {
    await App.CancelDownloadTask(taskID);
  },

  async getDownloadTasks(): Promise<DownloadTask[]> {
    return ((await App.GetDownloadTasks()) ?? []) as unknown as DownloadTask[];
  },

  async clearCompletedDownloadTasks(): Promise<void> {
    await App.ClearCompletedDownloadTasks();
  },

  async getDownloadProgress(): Promise<DownloadProgress> {
    return await App.GetDownloadProgress();
  },

  async retryDownloadTask(taskID: string): Promise<void> {
    await App.RetryDownloadTask(taskID);
  },

  async matchLocalManga(mangaID: string, provider: string): Promise<OnlineMangaItem[]> {
    return (await App.MatchLocalManga(mangaID, provider)) ?? [];
  },

  async linkMangaOnline(input: MangaOnlineLink): Promise<void> {
    await App.LinkMangaOnline(Models.MangaOnlineLink.createFrom(input));
  },

  async unlinkMangaOnline(mangaID: string): Promise<void> {
    await App.UnlinkMangaOnline(mangaID);
  },

  async previewMangaLink(input: MangaLinkPreviewInput): Promise<MangaLinkPreviewItem> {
    const res = await App.PreviewMangaLink(Models.MangaLinkPreviewInput.createFrom(input));
    return { ...res, pendingChapters: res.pendingChapters ?? [] };
  },

  async checkAllFollowedUpdates(): Promise<number> {
    return (await App.CheckAllFollowedUpdates()) ?? 0;
  },

  async getFollowedUpdateCheckStatus(): Promise<FollowedUpdateCheckProgress> {
    return await App.GetFollowedUpdateCheckStatus();
  },

  async openLogDirectory(): Promise<void> {
    await App.OpenLogDirectory();
  },

  async toggleMangaAutoFollow(mangaID: string): Promise<boolean> {
    return (await App.ToggleMangaAutoFollow(mangaID)) ?? false;
  },

  async getAllMangaOnlineLinks(): Promise<MangaOnlineLink[]> {
    return (await App.GetAllMangaOnlineLinks()) ?? [];
  },

  async loginCopyManga(username: string, password: string): Promise<CopyMangaLoginResult> {
    return await App.LoginCopyManga(username, password);
  },

  async logoutCopyManga(): Promise<void> {
    await App.LogoutCopyManga();
  },

  async getDevInfo(): Promise<DevInfo> {
    return await App.GetDevInfo();
  },

  async getCopyMangaAccounts(): Promise<CopyMangaAccount[]> {
    return (await App.GetCopyMangaAccounts()) ?? [];
  },

  async addCopyMangaAccount(username: string, password: string, token: string): Promise<void> {
    await App.AddCopyMangaAccount(username, password, token);
  },

  async deleteCopyMangaAccount(username: string): Promise<void> {
    await App.DeleteCopyMangaAccount(username);
  },

  async importCopyMangaAccounts(accounts: CopyMangaAccountInput[]): Promise<CopyMangaAccountImportResult> {
    const payload = accounts.map((acc) => Models.CopyMangaAccountInput.createFrom(acc));
    return await App.ImportCopyMangaAccounts(payload);
  },

  subscribe(eventName: string, callback: (payload: unknown) => void): () => void {
    if (!isWailsEnvironment()) {
      return () => {};
    }
    return Events.On(eventName, (ev) => {
      callback(ev.data);
    });
  },
};
