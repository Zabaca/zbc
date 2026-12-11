package main

import (
	"context"
	"errors"
	"time"
)

// Pictures and voice notes.
//
// Two things happen here and nowhere else:
//
//   - FILES IN. The space stores a text with its file named, then asks for the bytes (an `owed` item of kind `media`, only to a bridge whose work request says
//     `media`). The bridge downloads exactly that message's file from the phone's store, one file at a time (a video is up to 50 MB and is held whole once),
//     within the limit of its kind, and brings it on the door's media call. A file it will never copy (too large once downloaded, gone from the phone, or not
//     got after a few tries) is reported as a `media` outcome, and the space says so under the message. The space also names chats to read again for the files of
//     messages it stored before it knew they had one (`mediaRead`): the bridge reads each chat's last 30 days and pushes the messages that have a file.
//   - ONE PICTURE OUT. A send that carries a picture (offered only to a bridge that says `pictures`) is fetched from the space on the picture call and checked
//     before it goes anywhere (doSend, bridge.go); fetchPicture is that step. The upload to Google and the one request that sends it are gm.go's.
//
// Nothing here deletes, marks or changes anything on the phone: Phone.Download only reads. A file's bytes and its key are never logged or written to disk.

const (
	// mediaTriesMax is how many times a file that could not be got is tried before the bridge says it could not (outcome `failed`).
	mediaTriesMax = 3
	// filesRemembered bounds the handles kept in memory; past it they are forgotten and learned again on demand.
	filesRemembered = 5000
	// mediaLookbackExtra is how far past the window a file's chat is read to find its handle: a file is owed for at most a week, from a message at most 30 days old.
	mediaLookbackExtra = 8 * 24 * time.Hour
)

func fileKey(chatID, id string) string { return chatID + ":" + id }

// copiedKind says whether the space may ask for a file of this kind (wire.ts, TEXTS_COPIED_KINDS).
func copiedKind(kind string) bool {
	return kind == fileKindPhoto || kind == fileKindVoice || kind == fileKindVideo || kind == fileKindImage
}

// fileMax is the most a file of this kind is copied at: a video 50 MB, everything else 10 MB.
func fileMax(kind string) int64 {
	if kind == fileKindVideo {
		return videoMax
	}
	return smallFileMax
}

// sniffPicture tells a PNG or a JPEG from its first bytes (wire.ts, sniffPicture): the only pictures that go out.
func sniffPicture(b []byte) string {
	png := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a}
	if len(b) >= len(png) && string(b[:len(png)]) == string(png) {
		return "image/png"
	}
	if len(b) >= 3 && b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff {
		return "image/jpeg"
	}
	return ""
}

// rememberFile keeps the handle of a file seen on a message, so the bytes can be asked for when the space asks. Only a file worth copying is kept, and the
// memory is bounded: past the bound the handles are forgotten and read again from the phone when one is wanted.
func (b *bridge) rememberFile(chatID, id string, f *FileInfo) {
	if !f.copied() || !f.Ref.usable() {
		return
	}
	b.mu.Lock()
	if len(b.files) >= filesRemembered {
		b.files = map[string]*FileInfo{}
	}
	b.files[fileKey(chatID, id)] = f
	b.mu.Unlock()
}

// queueMedia takes a file the space asked for. The space offers each until it is kept, so one already queued or being copied is not queued again.
func (b *bridge) queueMedia(o wireOwed) bool {
	if o.ChatID == "" || o.ID == "" || !copiedKind(o.MediaKind) {
		return false // an offer the bridge cannot read is ignored and never reported
	}
	key := fileKey(o.ChatID, o.ID)
	b.mu.Lock()
	if b.mediaBusy[key] || b.now().Before(b.mediaRetry[key]) {
		b.mu.Unlock()
		return false
	}
	b.mediaBusy[key] = true
	b.mu.Unlock()
	select {
	case b.mediaQ <- o:
		return true
	default:
		// a queue that is full: the next heartbeat offers it again
		b.mu.Lock()
		delete(b.mediaBusy, key)
		b.mu.Unlock()
		return false
	}
}

// queueMediaRead takes the chats the space asked to be read again for their files.
func (b *bridge) queueMediaRead(ids []string) (acted bool) {
	if !b.cfg.Media {
		return false
	}
	for _, id := range ids {
		if !idOK(id) {
			continue
		}
		b.mu.Lock()
		skip := b.mediaReading[id] || b.now().Before(b.mediaReadRetry[id])
		if !skip {
			b.mediaReading[id] = true
		}
		b.mu.Unlock()
		if skip {
			continue
		}
		select {
		case b.mediaReadQ <- id:
			acted = true
		default:
			b.mu.Lock()
			delete(b.mediaReading, id)
			b.mu.Unlock()
		}
	}
	return acted
}

// mediaWorker copies the files the space asked for and reads the chats it named, one thing at a time, so at most one file is in memory.
func (b *bridge) mediaWorker(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case o := <-b.mediaQ:
			b.doMedia(ctx, o)
			b.mu.Lock()
			delete(b.mediaBusy, fileKey(o.ChatID, o.ID))
			b.mu.Unlock()
			b.flushOutcomes(ctx)
			b.pushAgain() // a file copied (nothing to report: the space stops offering it) is the space's cue that more may be waiting
		case id := <-b.mediaReadQ:
			b.readForFiles(ctx, id)
			b.mu.Lock()
			delete(b.mediaReading, id)
			b.mu.Unlock()
			b.pushAgain()
		}
	}
}

// refuseMedia records that a file will never be copied, for the space to hear (told by every heartbeat until it has).
func (b *bridge) refuseMedia(o wireOwed, reason string) {
	b.mu.Lock()
	b.mediaOut[fileKey(o.ChatID, o.ID)] = wireOutcome{Kind: "media", ChatID: o.ChatID, ID: o.ID, OK: false, Reason: reason}
	delete(b.mediaTries, fileKey(o.ChatID, o.ID))
	delete(b.mediaRetry, fileKey(o.ChatID, o.ID))
	b.mu.Unlock()
	b.count("files not copied ("+reason+")", 1)
}

// failedTry counts one failure to get a file and says whether it was the last the bridge makes (past mediaTriesMax the space is told it could not). The space
// offers a file every few seconds until it is kept, so the tries are spaced (SyncRetry, then twice that): a phone or a network that fails for a few seconds does not
// use them up.
func (b *bridge) failedTry(o wireOwed) bool {
	key := fileKey(o.ChatID, o.ID)
	b.mu.Lock()
	b.mediaTries[key]++
	tries := b.mediaTries[key]
	b.mediaRetry[key] = b.now().Add(time.Duration(tries) * b.cfg.SyncRetry)
	b.mu.Unlock()
	return tries >= mediaTriesMax
}

// doMedia copies one file: its handle, its download within the limit of its kind, and its way in to the space. Whatever is not final is left, and the space
// offers the file again with the next heartbeat; whatever is final is told as an outcome.
func (b *bridge) doMedia(ctx context.Context, o wireOwed) {
	if b.isLeftOut(o.ChatID) {
		return // never asked for, but a chat left out sends nothing of itself, files included
	}
	file, err := b.fileHandle(ctx, o.ChatID, o.ID)
	switch {
	case err == nil:
	case ctx.Err() != nil:
		return
	case errors.Is(err, errPhoneSilent):
		// the phone did not answer: it is asked again, but not at once and not at every ask (no try is used up): a phone that is off all night is not asked for this file more than once in SyncRetry
		b.mu.Lock()
		b.mediaRetry[fileKey(o.ChatID, o.ID)] = b.now().Add(b.cfg.SyncRetry)
		b.mu.Unlock()
		return
	case errors.Is(err, errFileGone):
		b.refuseMedia(o, "gone")
		return
	default:
		// errFilePending is here: a picture the phone has not uploaded yet is tried again, spaced, and is "failed" only after the tries
		if b.failedTry(o) {
			b.refuseMedia(o, "failed")
		}
		return
	}
	max := fileMax(o.MediaKind)
	if file.Size > max {
		b.refuseMedia(o, "too-large")
		return
	}
	data, err := b.phone.Download(ctx, file.Ref, max)
	switch {
	case err == nil:
	case ctx.Err() != nil:
		return
	case errors.Is(err, errFileTooLarge):
		b.refuseMedia(o, "too-large")
		return
	case errors.Is(err, errFileGone):
		b.refuseMedia(o, "gone")
		return
	default:
		b.out.Errorf("a file could not be got (%s)\n", b.out.Say(err))
		if b.failedTry(o) {
			b.refuseMedia(o, "failed")
		}
		return
	}
	if len(data) == 0 {
		b.refuseMedia(o, "failed")
		return
	}
	var se *SpaceError
	switch err := b.d.Space.Media(ctx, o.ChatID, o.ID, data); {
	case err == nil:
		b.count("files copied", 1)
		b.mu.Lock()
		delete(b.mediaTries, fileKey(o.ChatID, o.ID))
		delete(b.mediaRetry, fileKey(o.ChatID, o.ID))
		b.mu.Unlock()
	case ctx.Err() != nil:
	case errors.As(err, &se) && (se.Status == 409 || se.Status == 413):
		// the space is not waiting for it (kept, left out, deleted) or has named it too large itself: nothing more to do
		b.count("files the space did not want", 1)
	case errors.As(err, &se) && se.Status == 422:
		b.refuseMedia(o, "failed")
	default:
		b.out.Errorf("%s\n", b.out.Say(errors.New(describeSpaceError(err))))
		if b.failedTry(o) {
			b.refuseMedia(o, "failed")
		}
	}
}

// fileHandle finds the handle of a file by its chat and message: in what the bridge has seen, else by reading the chat back from the phone (a restart forgets
// them) and remembering every file found there. A message the phone no longer has is errFileGone.
func (b *bridge) fileHandle(ctx context.Context, chatID, id string) (*FileInfo, error) {
	b.mu.Lock()
	f := b.files[fileKey(chatID, id)]
	b.mu.Unlock()
	if f != nil {
		return f, nil
	}
	chat, found, err := b.lookupChat(ctx, chatID)
	if err != nil {
		return nil, err
	}
	if !found {
		return nil, errFileGone
	}
	msgs, err := b.phone.Messages(ctx, chat, b.now().Add(-b.cfg.Window-mediaLookbackExtra))
	if err != nil {
		return nil, err
	}
	pending := false
	for _, m := range msgs {
		if m.File != nil {
			b.rememberFile(chat.ID, m.ID, m.File)
			pending = pending || (m.ID == id && m.File.copied() && !m.File.Ref.usable())
		}
	}
	b.mu.Lock()
	f = b.files[fileKey(chatID, id)]
	b.mu.Unlock()
	if f == nil && pending {
		return nil, errFilePending
	}
	if f == nil {
		return nil, errFileGone
	}
	return f, nil
}

// readForFiles reads one chat's last 30 days again and pushes the messages that carry a file, as history (`mirror`): the space stored every message from before
// an earlier bridge with a label and nothing of its file, and gives a held message the file when it is pushed again with one. The chat's marker goes in a push of its own AFTER
// the messages are in (a marker stored first and the messages lost would never be repaired); a read that does not complete is tried again after a pause.
func (b *bridge) readForFiles(ctx context.Context, id string) {
	if b.isLeftOut(id) {
		return
	}
	retryLater := func() {
		b.mu.Lock()
		b.mediaReadRetry[id] = b.now().Add(b.cfg.SyncRetry)
		b.mu.Unlock()
	}
	chat, found, err := b.lookupChat(ctx, id)
	if err != nil {
		retryLater()
		return
	}
	var carried []wireMessage
	if found {
		since := b.now().Add(-b.cfg.Window)
		msgs, rerr := b.phone.Messages(ctx, chat, since)
		if rerr != nil {
			retryLater()
			return
		}
		for _, m := range b.wireMessages(chat, msgs, since, false) {
			if m.File != nil {
				carried = append(carried, m)
			}
		}
		if len(carried) > 0 {
			if err := b.emit(ctx, []pushItem{{chat, carried}}, true); err != nil {
				retryLater()
				return
			}
		}
	}
	// A chat the phone does not have, or one with no file in its last 30 days, is marked all the same: it is read once.
	marker := wirePush{Account: wireAccount{ID: b.cfg.Account}, Chats: []wireChat{}, Messages: []wireMessage{}, MediaRead: []string{id}}
	if err := b.sendPush(ctx, marker); err != nil {
		retryLater()
		return
	}
	b.count("chats read again for their files", 1)
}

// fetchPicture gets the picture of a send from the space and checks it before it goes anywhere: a PNG or a JPEG by its first bytes, the type and the length the
// space offered. A failure is certain (nothing was sent), and the reason is a short code the space has words for.
func (b *bridge) fetchPicture(ctx context.Context, o wireOwed) (*PictureJob, string) {
	p := o.Picture
	if !b.cfg.Pictures || p == nil || (p.Type != "image/png" && p.Type != "image/jpeg") || p.Size <= 0 || p.Size > pictureMax {
		return nil, "BAD_PICTURE"
	}
	fctx, cancel := context.WithTimeout(ctx, b.cfg.PictureStep)
	defer cancel()
	data, _, err := b.d.Space.Picture(fctx, o.MessageID, o.Key, pictureMax)
	if err != nil {
		return nil, "PICTURE_NOT_FETCHED"
	}
	if len(data) != p.Size || sniffPicture(data) != p.Type {
		return nil, "BAD_PICTURE"
	}
	name := "Photo.jpg"
	if p.Type == "image/png" {
		name = "Photo.png"
	}
	return &PictureJob{Bytes: data, Mime: p.Type, Name: name}, ""
}
