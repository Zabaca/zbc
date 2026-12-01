package main

import (
	"bytes"
	"os/exec"
	"runtime"
)

// The manual sign-in path puts the whole cURL, every Google cookie, on the clipboard (and
// from there into Universal Clipboard or a clipboard history). Once the program has read
// it, it clears the clipboard if the clipboard still holds exactly that text.

type clipboard interface {
	Read() ([]byte, error)
	Clear() error
}

type macClipboard struct{}

func (macClipboard) Read() ([]byte, error) { return exec.Command("pbpaste").Output() }
func (macClipboard) Clear() error {
	cmd := exec.Command("pbcopy")
	cmd.Stdin = bytes.NewReader(nil)
	return cmd.Run()
}

// systemClipboard is the Mac's clipboard, or nil elsewhere.
func systemClipboard() clipboard {
	if runtime.GOOS == "darwin" {
		return macClipboard{}
	}
	return nil
}

// clearClipboardIfHolds empties the clipboard when it holds the text just read, and says
// whether it did. A clipboard holding anything else is left alone.
func clearClipboardIfHolds(cb clipboard, data []byte) bool {
	if cb == nil {
		return false
	}
	now, err := cb.Read()
	if err != nil || len(bytes.TrimSpace(now)) == 0 || !bytes.Equal(bytes.TrimSpace(now), bytes.TrimSpace(data)) {
		return false
	}
	return cb.Clear() == nil
}
