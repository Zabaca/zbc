package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// The paired session as the pod keeps it. The library refreshes the session by itself (a token
// every day, cookies on connect), so it cannot live only in a read-only Secret: a restart would
// start from a session Google has since rotated. The pod has a small volume of its own for it.
//
//   - session.json is the session as it was last changed (a secret; mode 0600).
//   - seed.sha256 is the hash of the seed session (the Secret's GMESSAGES_SESSION entry, the
//     pairing the owner made) that session.json grew from. A hash, so nothing of the session is in it.
//
// Load starts from the volume's session, unless the Secret now holds a different seed: the owner signed
// in again and applied it, and that new pairing wins over the old session on the volume. Save
// writes the session whole, by renaming a finished file into place, so a kill in the middle leaves
// the old session and never half of one. This file and nothing else in the program writes a
// secret to disk (the Mac's sops store is another program's: sign-in).
//
// marks.json is the one other file, and not a secret: what the bridge still owes the space
// (bridgeMarks: one time and chat ids of the bridge's own), written the same atomic way and kept
// apart from the session, so a restart reads back what it was still owed. It holds no word, no
// number and no name.
type volumeStore struct {
	Dir string
}

const (
	sessionFile = "session.json"
	seedFile    = "seed.sha256"
	marksFile   = "marks.json"
)

var errNoSession = errors.New("there is no session: neither the volume nor the Secret holds one (the owner signs in with the bridge's sign-in command on the Mac)")

// Load returns the session to connect with, and records the seed it grew from.
func (v volumeStore) Load(seed []byte) ([]byte, error) {
	seed = bytes.TrimSpace(seed)
	held, heldErr := os.ReadFile(filepath.Join(v.Dir, sessionFile))
	heldSeed, _ := os.ReadFile(filepath.Join(v.Dir, seedFile))
	haveHeld := heldErr == nil && len(bytes.TrimSpace(held)) > 0
	switch {
	case len(seed) == 0 && haveHeld:
		return bytes.TrimSpace(held), nil
	case len(seed) == 0:
		return nil, errNoSession
	case haveHeld && string(bytes.TrimSpace(heldSeed)) == sha256Hex(seed):
		return bytes.TrimSpace(held), nil
	}
	// no session on the volume yet, or a new pairing in the Secret: start from the seed
	if err := v.write(sessionFile, seed); err != nil {
		return nil, err
	}
	if err := v.write(seedFile, []byte(sha256Hex(seed))); err != nil {
		return nil, err
	}
	return seed, nil
}

// Save stores the session as the library has it now.
func (v volumeStore) Save(session []byte) error {
	return v.write(sessionFile, bytes.TrimSpace(session))
}

// LoadMarks returns what the bridge still owed when it last stopped: nothing when the file is not
// there (the first run, or a volume from before it existed), an error when it cannot be read.
func (v volumeStore) LoadMarks() (bridgeMarks, error) {
	raw, err := os.ReadFile(filepath.Join(v.Dir, marksFile))
	if errors.Is(err, os.ErrNotExist) {
		return bridgeMarks{}, nil
	}
	if err != nil {
		return bridgeMarks{}, fmt.Errorf("the state volume's marks could not be read (%s)", errKind(err))
	}
	var m bridgeMarks
	if err := json.Unmarshal(raw, &m); err != nil {
		return bridgeMarks{}, errors.New("the state volume's marks are not readable")
	}
	return m, nil
}

// SaveMarks stores what the bridge owes now, whole.
func (v volumeStore) SaveMarks(m bridgeMarks) error {
	raw, err := json.Marshal(m)
	if err != nil {
		return err
	}
	return v.write(marksFile, raw)
}

// write puts a file in the volume by finishing a temporary one beside it and renaming it into place.
func (v volumeStore) write(name string, data []byte) error {
	tmp, err := os.CreateTemp(v.Dir, ".tmp-")
	if err != nil {
		return fmt.Errorf("the state volume could not be written (%s)", errKind(err))
	}
	defer os.Remove(tmp.Name())
	_, werr := tmp.Write(data)
	serr := tmp.Sync()
	cerr := tmp.Close()
	if err := errors.Join(werr, serr, cerr); err != nil {
		return fmt.Errorf("the state volume could not be written (%s)", errKind(err))
	}
	if err := os.Rename(tmp.Name(), filepath.Join(v.Dir, name)); err != nil {
		return fmt.Errorf("the state volume could not be written (%s)", errKind(err))
	}
	return nil
}

// errKind names a file error without quoting a path.
func errKind(err error) string {
	switch {
	case errors.Is(err, os.ErrPermission):
		return "permission denied"
	case errors.Is(err, os.ErrNotExist):
		return "no such folder"
	}
	return "write failed"
}
