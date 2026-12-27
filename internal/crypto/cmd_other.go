//go:build !windows

package crypto

import "os/exec"

func hideCommandWindow(_ *exec.Cmd) {}
