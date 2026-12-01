package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// What the bridge owes the space survives a pod restart: the start of the last complete pass and the
// chats whose Bring back is owed are on the volume, so a restart in a failing stretch does not begin
// from the space's newest-held marks, which a live text has already moved past a missed one.

func (h *harness) storedMarks(vol volumeStore) bridgeMarks {
	h.t.Helper()
	m, err := vol.LoadMarks()
	if err != nil {
		h.t.Fatal(err)
	}
	return m
}

// Chat C's read fails, live text B is pushed in C, the pod restarts: the missed text A, between the last
// complete pass and B, still reaches the space.
func TestARestartInAFailingStretchStillReadsTheTextThatWasMissed(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	vol := volumeStore{Dir: t.TempDir()}
	c := caseNamed(t, h.cases, "read-with-reply")
	h.upToDateExcept(c.Chat.ID)
	h.space.setNewest(c.Chat.ID, c.newest(), "held")
	h.startWith(vol)
	h.live()
	eventually(t, "the first complete pass to be kept on the volume", func() bool { return h.storedMarks(vol).PassStart != "" })
	passStart, err := time.Parse(time.RFC3339Nano, h.storedMarks(vol).PassStart)
	if err != nil {
		t.Fatal(err)
	}
	missedA := TextMsg{ChatID: c.Chat.ID, ID: "missed-A", At: passStart.Add(time.Millisecond), Text: "the text that was missed"}
	liveB := TextMsg{ChatID: c.Chat.ID, ID: "live-B", At: passStart.Add(2 * time.Millisecond), Text: "the text that arrived live"}
	h.addMessage(c.Chat.ID, missedA)
	h.addMessage(c.Chat.ID, liveB)
	h.phone.mu.Lock()
	h.phone.failReads[c.Chat.ID] = 1_000_000
	h.phone.mu.Unlock()
	h.phone.send(PhoneEvent{Kind: EvRecovered}) // the connection dropped and came back: the pass reads C, and C's read fails
	eventually(t, "the read of C to fail", func() bool {
		h.phone.mu.Lock()
		defer h.phone.mu.Unlock()
		return h.phone.failReads[c.Chat.ID] < 1_000_000
	})
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &liveB})
	eventually(t, "the live text", func() bool { return h.hasStored(c.Chat.ID, "live-B") })
	h.stop() // the pod restarts here
	if h.hasStored(c.Chat.ID, "missed-A") {
		t.Fatal("the missed text was read before the restart: the test is not in the stretch it means to be")
	}
	if got := h.storedMarks(vol).PassStart; got != isoTime(passStart) {
		t.Fatalf("a pass that did not complete moved the kept start from %s to %s", isoTime(passStart), got)
	}
	h.phone.mu.Lock()
	h.phone.failReads[c.Chat.ID] = 0
	h.phone.mu.Unlock()
	h.startWith(vol)
	defer h.stop()
	eventually(t, "the missed text to be read after the restart", func() bool { return h.hasStored(c.Chat.ID, "missed-A") })
}

// A Bring back that failed, then a live text in its chat, then a restart: the history is still brought back.
func TestARestartKeepsABringBackThatWasStillOwed(t *testing.T) {
	h := newHarness(t)
	h.cfg.Window = 3000 * 24 * time.Hour
	h.cfg.SyncRetry = time.Minute // no retry before the restart: the owing is what is tested
	vol := volumeStore{Dir: t.TempDir()}
	c := caseNamed(t, h.cases, "read-with-reply")
	h.upToDateExcept(c.Chat.ID)
	h.space.setNewest(c.Chat.ID, c.newest(), "held")
	h.space.owed = []wireOwed{{Kind: "fill", ChatID: c.Chat.ID, Days: 30}}
	// the Bring back's read fails, and so does the first pass's if it gets to the chat after the owing
	// is made; every read of the chat fails until the restart
	h.phone.failReads[c.Chat.ID] = 1_000_000
	h.startWith(vol)
	eventually(t, "the Bring back to be reported failed", func() bool {
		h.space.mu.Lock()
		defer h.space.mu.Unlock()
		for _, o := range h.space.outcomes {
			if o.ChatID == c.Chat.ID && !o.OK {
				return true
			}
		}
		return false
	})
	eventually(t, "the owing to be kept on the volume", func() bool {
		o := h.storedMarks(vol).Owed
		return len(o) == 1 && o[0] == c.Chat.ID
	})
	liveB := TextMsg{ChatID: c.Chat.ID, ID: "live-B", At: h.cfg.Now(), Text: "the text that arrived live"}
	h.addMessage(c.Chat.ID, liveB)
	h.phone.send(PhoneEvent{Kind: EvMessage, Msg: &liveB})
	eventually(t, "the live text", func() bool { return h.hasStored(c.Chat.ID, "live-B") })
	h.stop()
	if n := len(h.space.storedIn(c.Chat.ID)); n != 1 {
		t.Fatalf("the history was brought back before the restart (%d held): the test is not in the stretch it means to be", n)
	}
	h.phone.mu.Lock()
	h.phone.failReads[c.Chat.ID] = 0
	h.phone.mu.Unlock()
	h.startWith(vol)
	defer h.stop()
	eventually(t, "the history to be brought back after the restart", func() bool { return len(h.space.storedIn(c.Chat.ID)) >= len(c.Texts)+1 })
	eventually(t, "the owing to be let go of on the volume once paid", func() bool { return len(h.storedMarks(vol).Owed) == 0 })
}

// No marks on the volume (the first run, a volume from before the file): the old rule, no gap, no error.
// Marks that cannot be read are told and treated as none.
func TestNoMarksOrUnreadableMarksStartFromWhatTheSpaceHolds(t *testing.T) {
	for _, tc := range []struct {
		name string
		file string
	}{{"none", ""}, {"unreadable", "{not json"}} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			h.cfg.Window = 3000 * 24 * time.Hour
			dir := t.TempDir()
			if tc.file != "" {
				if err := os.WriteFile(filepath.Join(dir, marksFile), []byte(tc.file), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			c := caseNamed(t, h.cases, "read-with-reply")
			h.upToDateExcept(c.Chat.ID)
			h.space.setNewest(c.Chat.ID, c.newest(), "held")
			h.startWith(volumeStore{Dir: dir})
			defer h.stop()
			h.live()
			eventually(t, "a complete pass", func() bool { return strings.Contains(h.out.all(), "catch-up:") })
			if reads := h.phone.readChats(); len(reads) != 0 {
				t.Errorf("%d chats were read though the space held everything and no gap was kept", len(reads))
			}
			eventually(t, "the pass to be kept", func() bool { return (volumeStore{Dir: dir}).hasPassStart() })
		})
	}
}

func (v volumeStore) hasPassStart() bool {
	m, err := v.LoadMarks()
	return err == nil && m.PassStart != ""
}

// The marks are a file of their own beside the session: neither touches the other, and the marks hold
// a time and the bridge's chat ids, nothing else.
func TestTheMarksAreApartFromTheSessionAndHoldOnlyATimeAndChatIDs(t *testing.T) {
	dir := t.TempDir()
	v := volumeStore{Dir: dir}
	seed := []byte(`{"pairing":"one","token":"secret-token"}`)
	if _, err := v.Load(seed); err != nil {
		t.Fatal(err)
	}
	if m, err := v.LoadMarks(); err != nil || m.PassStart != "" || len(m.Owed) != 0 {
		t.Fatalf("%+v %v", m, err)
	}
	want := bridgeMarks{PassStart: "2026-11-25T10:00:00.000Z", Owed: []string{"chat-1", "chat-2"}}
	if err := v.SaveMarks(want); err != nil {
		t.Fatal(err)
	}
	got, err := v.LoadMarks()
	if err != nil || got.PassStart != want.PassStart || strings.Join(got.Owed, ",") != "chat-1,chat-2" {
		t.Fatalf("%+v %v", got, err)
	}
	if held, _ := os.ReadFile(filepath.Join(dir, sessionFile)); string(held) != string(seed) {
		t.Error("saving the marks changed the session file")
	}
	if err := v.Save([]byte(`{"pairing":"one","token":"fresh"}`)); err != nil {
		t.Fatal(err)
	}
	if got, _ := v.LoadMarks(); got.PassStart != want.PassStart {
		t.Error("saving the session changed the marks")
	}
	raw, err := os.ReadFile(filepath.Join(dir, marksFile))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "token") || strings.Contains(string(raw), "pairing") {
		t.Error("the marks file holds something of the session")
	}
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(raw, &keys); err != nil {
		t.Fatal(err)
	}
	for k := range keys {
		if k != "passStart" && k != "owed" {
			t.Errorf("the marks file holds %q", k)
		}
	}
	info, err := os.Stat(filepath.Join(dir, marksFile))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Errorf("%v %v", info, err)
	}
	entries, _ := os.ReadDir(dir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".tmp-") {
			t.Errorf("a temporary file was left: %s", e.Name())
		}
	}
}
