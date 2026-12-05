package main

import (
	"context"
	"errors"
	"sort"
	"time"
)

// Read marks, both ways (the space's side is the inbox's ADR 0001, decision 40).
//
// THE PHONE TO THE SPACE. The phone says a chat has nothing unread (a conversation event that is no longer unread, and every listed chat that is not unread on a
// catch-up). That is told to the space as an `events` read mark: every incoming message of the chat sent at or before the time of the chat's latest message is
// read there. It is the phone's own word and only ever clears; it is never sent back to the phone.
//
// THE SPACE TO THE PHONE, WHICH THE OTHER PERSON CAN SEE. A read mark on the phone is seen by the other side (read receipts), so the bridge makes one for exactly one reason:
// the space offered it, as an `owed` of kind `read`, because the OWNER opened that conversation in the space. The space never offers one for a push, a mirror, a catch-up, the
// phone's own marks or Claude, and drops an offer two minutes after it was made. This file adds nothing to that: it makes no mark of its own, makes none while the switch is off
// (Config.Reads), and asks the phone to mark from one place, doRead, which the phone's MarkChatRead guards again (the chat is still unread and its latest message is the one the owner
// was shown, else nothing is marked). Only counts are logged, never a chat or a word.

// queueRead takes a read mark the space offered. The space offers each every heartbeat until it hears what became of it, so one queued or being made, one whose outcome is waiting to
// be told, and one the phone did not answer a moment ago are not queued again.
func (b *bridge) queueRead(o wireOwed) bool {
	if o.ChatID == "" || o.UpTo == "" {
		return false
	}
	key := o.ChatID + ":" + o.UpTo
	b.mu.Lock()
	// when this mark was first offered: doRead refuses it as too late past ReadMaxWait, so no mark is made after the space has dropped it
	if _, seen := b.readFirst[key]; !seen {
		b.readFirst[key] = b.now()
	}
	for k, at := range b.readFirst {
		if b.now().Sub(at) > 10*time.Minute {
			delete(b.readFirst, k)
		}
	}
	_, answered := b.readOut[key]
	wait, waiting := b.readRetry[key]
	if waiting && !b.now().Before(wait) {
		delete(b.readRetry, key)
		waiting = false
	}
	if b.readBusy[key] || answered || waiting {
		b.mu.Unlock()
		return false
	}
	b.readBusy[key] = true
	b.mu.Unlock()
	select {
	case b.readQ <- o:
		return true
	default:
		b.mu.Lock()
		delete(b.readBusy, key)
		b.mu.Unlock()
		return false
	}
}

// readWorker makes the marks the space offered, one after another.
func (b *bridge) readWorker(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case o := <-b.readQ:
			b.doRead(ctx, o)
		}
	}
}

func (b *bridge) setReadOutcome(o wireOutcome) {
	b.mu.Lock()
	b.readOut[o.ChatID+":"+o.UpTo] = o
	b.mu.Unlock()
}

// doRead makes one read mark and keeps what became of it for the space. The ONE place the bridge asks the phone to mark a chat read (boundary_test.go pins it).
func (b *bridge) doRead(ctx context.Context, o wireOwed) {
	key := o.ChatID + ":" + o.UpTo
	defer func() {
		b.mu.Lock()
		delete(b.readBusy, key)
		b.mu.Unlock()
	}()
	if !b.cfg.Reads {
		return
	}
	b.mu.Lock()
	first := b.readFirst[key]
	b.mu.Unlock()
	late := !first.IsZero() && b.now().Sub(first) > b.cfg.ReadMaxWait
	settle := func(ok bool, reason string) {
		b.setReadOutcome(wireOutcome{Kind: "read", ChatID: o.ChatID, UpTo: o.UpTo, OK: ok, Reason: reason})
		b.flushOutcomes(ctx)
	}
	refuse := func(reason string) {
		settle(false, reason)
		b.count("read marks left alone", 1)
	}
	// not known: nothing is reported, the mark is tried again after a pause while the space still offers it, and the space drops it after its two minutes
	hold := func(err error) {
		b.mu.Lock()
		b.readRetry[key] = b.now().Add(b.cfg.ReadRetry)
		b.mu.Unlock()
		b.count("read marks not answered (tried again while offered)", 1)
		b.out.Errorf("a read mark was not answered (%s)\n", b.out.Say(err))
		// The retry is due after ReadRetry, and the space's offer of the mark is what brings it back: with a held connection the next ask may be a minute away, past ReadMaxWait, so the bridge asks when the retry
		// comes due (and with none the heartbeat's own pace does).
		if b.push != nil {
			go func() {
				if sleepCtx(ctx, b.cfg.ReadRetry) {
					b.push.again()
				}
			}()
		}
	}
	// The space drops a mark two minutes after the owner opened the chat: one that waited here longer than ReadMaxWait (the phone was not answering, or other marks were ahead of it) is
	// refused, so nothing is marked after the space has written that it expired. Nothing was marked.
	if late {
		refuse("TOO_LATE")
		return
	}
	// a chat the owner left out is never touched, in or out
	if b.isLeftOut(o.ChatID) {
		refuse("LEFT_OUT")
		return
	}
	rctx, cancel := context.WithTimeout(ctx, b.cfg.ReadTimeout)
	defer cancel()
	chat, found, err := b.lookupChat(rctx, o.ChatID)
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		hold(err)
		return
	}
	if !found {
		refuse("UNKNOWN_CHAT")
		return
	}
	marked, err := b.phone.MarkChatRead(rctx, chat, o.UpTo)
	var refused *ReadRefusedError
	switch {
	case err == nil:
		settle(true, "")
		if marked {
			b.count("read marks made", 1)
		} else {
			b.count("read marks already read on the phone (nothing sent)", 1)
		}
	case errors.As(err, &refused):
		refuse(sanitizeReason(refused.Reason))
	default:
		if ctx.Err() != nil {
			return
		}
		hold(err)
	}
}

// notePhoneRead records that the phone shows this chat read as of `last` (the time of its latest message). It is told to the space on the next heartbeat. A chat the owner left out is never
// noted, the same time is never told twice, and with the switch off nothing is.
func (b *bridge) notePhoneRead(chatID string, last time.Time) {
	b.notePhoneReads([]Chat{{ID: chatID, Last: last}})
}

// notePhoneReads is notePhoneRead for several chats at once (a catch-up lists them together, so they are told together).
func (b *bridge) notePhoneReads(chats []Chat) {
	if !b.cfg.Reads {
		return
	}
	told := false
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, c := range chats {
		last := c.Last.Truncate(time.Millisecond)
		if c.Last.IsZero() || b.leftOut[c.ID] || !last.After(b.phoneReadSent[c.ID]) || !last.After(b.phoneReads[c.ID]) {
			continue
		}
		b.phoneReads[c.ID] = last
		told = true
	}
	if told {
		b.reportSoon()
	}
}

// flushPhoneReads tells the space which chats the phone shows read: one `events` call carrying read marks and nothing else, on the heartbeat, so a space that is down simply hears it
// later. A chat the owner left out since is dropped here, as every path to the space is.
func (b *bridge) flushPhoneReads(ctx context.Context) {
	if !b.cfg.Reads {
		return
	}
	b.flushMu.Lock()
	defer b.flushMu.Unlock()
	b.mu.Lock()
	var reads []wireRead
	sent := map[string]time.Time{}
	for id, at := range b.phoneReads {
		if b.leftOut[id] {
			delete(b.phoneReads, id)
			continue
		}
		if len(reads) >= maxReadsPerEvents {
			break
		}
		reads = append(reads, wireRead{ChatID: id, UpTo: isoTime(at), At: isoTime(b.now())})
		sent[id] = at
	}
	b.mu.Unlock()
	if len(reads) == 0 {
		return
	}
	sort.Slice(reads, func(i, j int) bool { return reads[i].ChatID < reads[j].ChatID })
	res, err := b.d.Space.Events(ctx, wireEvents{Account: wireAccount{ID: b.cfg.Account}, Edits: []struct{}{}, Deletions: []struct{}{}, Reads: reads})
	if err != nil {
		if ctx.Err() != nil {
			return
		}
		var se *SpaceError
		if !(errors.As(err, &se) && se.Refused()) {
			b.spaceFailed(err)
			return // the next heartbeat tells it again
		}
		// the parser will never take this body: dropped, so it is not told for ever
		b.count("phone read marks refused by the space", len(reads))
	} else {
		b.spaceUp()
		b.count("phone read marks sent", len(reads))
		b.count("phone read marks the space did not hold", res.Unknown)
	}
	b.mu.Lock()
	for id, at := range sent {
		if cur, ok := b.phoneReads[id]; ok && cur.Equal(at) {
			delete(b.phoneReads, id)
		}
		if at.After(b.phoneReadSent[id]) {
			b.phoneReadSent[id] = at
		}
	}
	b.mu.Unlock()
}
