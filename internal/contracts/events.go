package contracts

type ThemeResolvedPayload struct {
	Mode     string `json:"mode"`
	Resolved string `json:"resolved"`
}

const (
	EventSettingsUpdated             = "settings:updated"
	EventThemeResolved               = "theme:resolved"
	EventLibraryUpdated              = "library:updated"
	EventFilesDropped                = "files:dropped"
	EventDownloadProgress            = "download:progress"
	EventDownloadTasksUpdated        = "download:tasks_updated"
	EventFollowedUpdateCheckProgress = "followed_update:check_progress"
)
