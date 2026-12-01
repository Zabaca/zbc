package main

import (
	"bytes"
	"testing"
	"time"
)

// TEXTS_FILES=off undoes the slice: no file is named on the wire and a message with words and a file keeps the label it had before, so the space
// sees what a bridge that copies no files sees.
func TestWithFilesOffNoFileIsNamedAndTheLabelStaysInTheWords(t *testing.T) {
	for _, on := range []bool{true, false} {
		h := newHarness(t)
		h.cfg.Window = 3000 * 24 * time.Hour
		h.cfg.Media, h.cfg.Pictures = on, on
		pic := caseNamed(t, h.cases, "picture")
		msg, _ := textFromMessage(withWordsAndAFile(t, pic, "look at this"))
		msg.ChatID, msg.ID = pic.Chat.ID, "words-and-file"
		if msg.Text != "look at this" || msg.TextWithLabels != "look at this\n[Photo]" {
			t.Fatalf("the mapping is wrong: %q / %q", msg.Text, msg.TextWithLabels)
		}
		h.phone.mu.Lock()
		h.phone.msgs[pic.Chat.ID] = append(h.phone.msgs[pic.Chat.ID], msg)
		h.phone.mu.Unlock()
		h.start()
		h.live()
		eventually(t, "the fill", func() bool {
			for _, m := range h.space.storedIn(pic.Chat.ID) {
				if m.ID == "words-and-file" {
					return true
				}
			}
			return false
		})
		for _, m := range h.space.storedIn(pic.Chat.ID) {
			if on && m.ID == "words-and-file" && (m.File == nil || m.Text != "look at this") {
				t.Errorf("files on: %q %+v", m.Text, m.File)
			}
			if !on && m.File != nil {
				t.Errorf("files off, but a file is named: %+v", m)
			}
			if !on && m.ID == "words-and-file" && m.Text != "look at this\n[Photo]" {
				t.Errorf("files off: the text is %q", m.Text)
			}
		}
		if !on && bytes.Contains(h.space.allBytes(), []byte(`"file"`)) {
			t.Error("files off, but a request names a file")
		}
		h.stop()
	}
}
