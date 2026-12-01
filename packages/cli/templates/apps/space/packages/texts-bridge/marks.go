package main

import (
	"bytes"
	"encoding/json"
	"sort"
	"time"
)

// What the bridge still owes the space, kept on the pod's volume so a restart reads it back.
//
// The space's "newest held per chat" moves forward with every live text, so a text that was missed
// (a read that failed, a connection that dropped) and then a newer live text in the same chat would
// sit below it for good if a restart began from it alone. Two things survive a restart:
//
//   - PassStart: the start of the last pass that completed in full. Everything before it is in the
//     space; what came after may not be. On boot a gap opens from it (as a reconnect opens one), and
//     the first catch-up reads every chat with a message since back to it. None stored (the first
//     run, a volume from before this file): no gap, the space's marks alone, as before.
//   - Owed: the chat ids of Bring backs not yet pushed. On boot each is owed again, read back the
//     whole window.
//
// The file holds no word, no number other than the bridge's own chat ids and no name. It is
// rewritten, whole, whenever one of the two changes (volume.go's one atomic write); a write that
// fails is logged and the bridge goes on, owing what it owed in memory.

type bridgeMarks struct {
	PassStart string   `json:"passStart,omitempty"`
	Owed      []string `json:"owed,omitempty"`
}

// restoreMarks reads the marks back at boot, before anything is read from the phone, and owes what
// they say. An unreadable file is told and treated as none.
func (b *bridge) restoreMarks() {
	m, err := b.d.Store.LoadMarks()
	if err != nil {
		b.out.Errorf("%s; starting from what the space holds\n", b.out.Say(err))
		return
	}
	if at, perr := time.Parse(time.RFC3339Nano, m.PassStart); perr == nil {
		b.openGap(at)
		b.mu.Lock()
		b.marksPass = at
		b.mu.Unlock()
	}
	since := b.now().Add(-b.cfg.Window)
	b.mu.Lock()
	for _, id := range m.Owed {
		if idOK(id) {
			b.owed[id] = owedRead{since: since, mirror: true}
		}
	}
	b.mu.Unlock()
	if len(m.Owed) > 0 || m.PassStart != "" {
		b.out.Printf("restarted: reading back from the last complete pass, with %d Bring backs still owed\n", len(m.Owed))
	}
}

// saveMarks writes the marks when they differ from what the volume holds.
func (b *bridge) saveMarks() {
	b.marksMu.Lock()
	defer b.marksMu.Unlock()
	b.mu.Lock()
	m := bridgeMarks{}
	if !b.marksPass.IsZero() {
		m.PassStart = isoTime(b.marksPass)
	}
	for id := range b.owed {
		m.Owed = append(m.Owed, id)
	}
	b.mu.Unlock()
	sort.Strings(m.Owed)
	raw, err := json.Marshal(m)
	if err != nil || bytes.Equal(raw, b.marksSaved) {
		return
	}
	if err := b.d.Store.SaveMarks(m); err != nil {
		b.out.Errorf("what is still owed could not be stored: %s\n", b.out.Say(err))
		return
	}
	b.marksSaved = raw
}
