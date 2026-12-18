/**
 * Hardy Annuals scoring app – core logic (shared by the Apps Script store and the tests).
 *
 * Everything that happens on a phone is an EVENT. The store keeps every event and works out
 * the current state from them, so nothing is ever overwritten and every change can be traced.
 *
 * Event: {id, ts, round, by, type, ...}
 *   id    unique per event (the phone makes it) – sending the same event twice is harmless
 *   ts    phone clock, ms – orders a player's own changes
 *   by    player id of the phone's owner
 *   type  score | settle | pickup | move | confirm | bbm | skip | submit | unsubmit | results | draw | live | fix |
 *         search | searchend
 *
 *   score    {player, hole (1-18), strokes}  strokes: whole number, 0 = picked up, null = clear
 *   settle   {player, hole, strokes}         phones disagreed; the group agrees this score.
 *                                            Copies entered before it no longer count.
 *                                            Not by the player whose score it is, unless nobody
 *                                            else in the group has a working (unskipped) phone.
 *   pickup   {player, hole}                  the player's own pick-up declaration (by === player):
 *                                            0 on every phone, beats every copy and settle. Only the
 *                                            player's own score event (their + / −) undoes it.
 *   move     {player, group}                 group key, or null = not playing (no-show)
 *            (a league player not entered yet can be moved into a group: a late entry)
 *   confirm  {group}                         the group's line-up is confirmed on the tee
 *   bbm      {player, in: true|false}        enter / withdraw from Big Boy Money
 *   skip     {group, player}                 that player's phone is dead / not being used: the group
 *                                            can submit without waiting for it
 *   retire   {player, after (0-17)}          (18 Dec) the player stopped playing after that hole. Holes
 *                                            after it count as pick-ups on every phone; their phone
 *                                            is no longer waited for. By anyone in the group (or an
 *                                            admin). Sending it again with another hole moves it.
 *                                            While retired, nobody can change those holes.
 *   unretire {player}                        undo a retire: the holes go back to what they were
 *
 * A group can only submit when EVERY phone in the group (players in the group, less any skipped)
 * has a score for every player on every hole, and they all agree (or the group has settled it).
 *   submit   {group}                         the group's cards are finished
 *   unsubmit {group}                         admin only – reopen a submitted group
 *   results  {mode: 'preview'|'send'|'trial', target?} admin only – ask the PC (target = an earlier
 *                                            round's id, to close a round that's still open)
 *   draw     {}                              admin only – the real draw is out: the PC publishes the tee times
 *   search    {sid, player, hole}            ball search started (3-minute timer) for that player's ball
 *   searchend {sid, secs}                    the search stopped after secs (180 = time ran out)
 *            One lost ball = one search: a start for the same player while that search is
 *            still running (two phones, no signal, any hole) counts once. Every other
 *            press counts, however quickly it was stopped (Craig, 8 Dec).
 * Admin events carry the admin PIN; the store refuses them without it and never keeps the PIN.
 */

var HA = (function () {
  'use strict';

  var SEARCH_SECS = 180;

  function byOrder(a, b) {
    // Phone clock first, then the order the store received them.
    return (a.ts - b.ts) || ((a.seq || 0) - (b.seq || 0));
  }

  function isAdmin(round, playerId) {
    return (round.admins || []).indexOf(playerId) >= 0;
  }

  /** Work out the round's state from the published round and its events. */
  function derive(round, events) {
    var players = {};
    (round.players || []).forEach(function (p) { players[p.id] = p; });
    // League players not entered in the competition yet: they can go in the BBM, nothing else.
    var league = {};
    (round.league || []).forEach(function (p) { league[p.id] = p; });

    // Groups start from the club draw.
    var groups = {}, order = [];
    (round.groups || []).forEach(function (g) {
      groups[g.key] = { key: g.key, time: g.time, players: g.players.slice(), skipped: {}, confirmed: false,
                        confirmedAt: null, confirmedBy: null, submitted: false, submittedBy: null,
                        submittedAt: null };
      order.push(g.key);
    });
    function groupOf(pid) {
      for (var i = 0; i < order.length; i++) if (groups[order[i]].players.indexOf(pid) >= 0) return groups[order[i]];
      return null;
    }

    var bbm = {};
    (round.bbm || []).forEach(function (pid) { bbm[pid] = { in: true, source: 'email' }; });

    var copies = {};      // copies[player][hole][by] = {v, ts}
    var settled = {};     // settled[player][hole] = {v, ts, by}
    var noShows = {};
    var late = {};        // late[player] = {by, ts}: added on the day without being entered
    var ignored = [];
    var requests = [];
    var lives = [], fixes = [];
    var draws = [];
    var searchStarts = [], searchEnds = {};
    var retired = {};     // retired[player] = {after, by, ts, prev}: stopped after that hole (18 Dec)

    function retiredHole(pid, h) { var r = retired[pid]; return !!(r && h > r.after); }
    function unretire(pid) {        // put the retired holes back as they were before the retire
      var r = retired[pid]; if (!r) return;
      for (var h = r.after + 1; h <= 18; h++) {
        var st = (settled[pid] || {})[h];
        if (!st || !st.retired) continue;
        if (r.prev[h]) settled[pid][h] = r.prev[h]; else delete settled[pid][h];
      }
      delete retired[pid];
    }

    events.slice().sort(byOrder).forEach(function (e) {
      var g;
      switch (e.type) {
        case 'move':
          // Late entry (9 Dec): a league player who hasn't entered yet can be added to a group on the
          // day. From then on they're a player like any other (they must be entered in the club
          // competition before the results can go - the PC checks).
          if (!players[e.player] && league[e.player] && e.group && groups[e.group]) {
            if (groups[e.group].submitted) { ignored.push([e.id, 'group already submitted']); return; }
            players[e.player] = league[e.player];
            late[e.player] = { by: e.by, ts: e.ts };
          }
          if (!players[e.player]) { ignored.push([e.id, 'unknown player']); return; }
          g = groupOf(e.player);
          if (g && g.submitted) { ignored.push([e.id, 'group already submitted']); return; }
          if (g) g.players.splice(g.players.indexOf(e.player), 1);
          if (e.group && groups[e.group]) {
            if (groups[e.group].submitted) { ignored.push([e.id, 'group already submitted']); return; }
            groups[e.group].players.push(e.player);
            delete noShows[e.player];
          } else {
            noShows[e.player] = { by: e.by, ts: e.ts };
          }
          return;

        case 'confirm':
          g = groups[e.group];
          if (!g) { ignored.push([e.id, 'unknown group']); return; }
          if (!g.confirmed) { g.confirmed = true; g.confirmedAt = e.ts; g.confirmedBy = e.by; }
          return;

        case 'bbm':
          if (!players[e.player] && !league[e.player]) { ignored.push([e.id, 'unknown player']); return; }
          g = groupOf(e.player);
          // Entries close for a player once their group is confirmed on the tee (for everyone,
          // admins included; a late change is made on the PC with `bbm late`).
          if (g && g.confirmed && e.ts > g.confirmedAt) {
            ignored.push([e.id, 'BBM closed – group already on the tee']); return;
          }
          bbm[e.player] = { in: !!e.in, source: 'app', by: e.by, ts: e.ts };
          return;

        case 'score':
          if (!players[e.player] || !(Number.isInteger(e.hole) && e.hole >= 1 && e.hole <= 18)) { ignored.push([e.id, 'bad score']); return; }
          g = groupOf(e.player);
          if (g && g.submitted && !isAdmin(round, e.by)) { ignored.push([e.id, 'group already submitted']); return; }
          var s = e.strokes;
          if (s !== null && !(Number.isInteger(s) && s >= 0 && s <= 15)) { ignored.push([e.id, 'bad strokes']); return; }
          if (retiredHole(e.player, e.hole)) { ignored.push([e.id, 'retired – undo the retire first']); return; }
          var pu = isPickup(settled, e.player, e.hole);
          if (pu && e.by !== e.player) { ignored.push([e.id, 'picked up – only the player can change it']); return; }
          copies[e.player] = copies[e.player] || {};
          if (pu) {                      // the player changing their own pick-up: back to normal scoring
            delete settled[e.player][e.hole];
            copies[e.player][e.hole] = {};
          }
          copies[e.player][e.hole] = copies[e.player][e.hole] || {};
          if (s === null) delete copies[e.player][e.hole][e.by];
          else copies[e.player][e.hole][e.by] = { v: s, ts: e.ts };
          return;

        case 'settle':
          if (!players[e.player] || !(Number.isInteger(e.hole) && e.hole >= 1 && e.hole <= 18) || !(Number.isInteger(e.strokes) && e.strokes >= 0)) { ignored.push([e.id, 'bad settle']); return; }
          g = groupOf(e.player);
          if (g && g.submitted && !isAdmin(round, e.by)) { ignored.push([e.id, 'group already submitted']); return; }
          if (isPickup(settled, e.player, e.hole)) { ignored.push([e.id, 'picked up – only the player can change it']); return; }
          if (retiredHole(e.player, e.hole)) { ignored.push([e.id, 'retired – undo the retire first']); return; }
          // Your own score is settled by the others in the group – unless nobody else has a working phone.
          if (e.by === e.player && g && g.players.some(function (p) { return p !== e.player && !g.skipped[p] && !retired[p]; })) {
            ignored.push([e.id, 'your own score is settled by the others in the group']); return;
          }
          settled[e.player] = settled[e.player] || {};
          settled[e.player][e.hole] = { v: e.strokes, ts: e.ts, by: e.by };
          return;

        case 'pickup':
          // The player declares their own pick-up: 0 on every phone, beats anything entered.
          if (!players[e.player] || !(Number.isInteger(e.hole) && e.hole >= 1 && e.hole <= 18)) { ignored.push([e.id, 'bad pick-up']); return; }
          if (e.by !== e.player) { ignored.push([e.id, 'only the player can declare a pick-up']); return; }
          g = groupOf(e.player);
          if (g && g.submitted && !isAdmin(round, e.by)) { ignored.push([e.id, 'group already submitted']); return; }
          if (isPickup(settled, e.player, e.hole)) { ignored.push([e.id, 'already picked up']); return; }
          if (retiredHole(e.player, e.hole)) { ignored.push([e.id, 'retired – undo the retire first']); return; }
          copies[e.player] = copies[e.player] || {};
          copies[e.player][e.hole] = {};
          settled[e.player] = settled[e.player] || {};
          settled[e.player][e.hole] = { v: 0, ts: e.ts, by: e.by, pickup: true };
          return;

        case 'skip':
          g = groups[e.group];
          if (!g || g.players.indexOf(e.player) < 0) { ignored.push([e.id, 'not in that group']); return; }
          if (g.players.indexOf(e.by) < 0 && !isAdmin(round, e.by)) { ignored.push([e.id, 'only the group can do that']); return; }
          if (g.submitted) { ignored.push([e.id, 'group already submitted']); return; }
          g.skipped[e.player] = true;
          return;

        case 'retire':
        case 'unretire':
          // A player stops mid-round (18 Dec): what's on their card counts; the rest are pick-ups.
          if (!players[e.player]) { ignored.push([e.id, 'unknown player']); return; }
          if (e.type === 'retire' && !(Number.isInteger(e.after) && e.after >= 0 && e.after <= 17)) { ignored.push([e.id, 'bad retire']); return; }
          g = groupOf(e.player);
          if (!g) { ignored.push([e.id, 'not in a group']); return; }
          if (g.players.indexOf(e.by) < 0 && !isAdmin(round, e.by)) { ignored.push([e.id, 'only the group can do that']); return; }
          if (g.submitted && !isAdmin(round, e.by)) { ignored.push([e.id, 'group already submitted']); return; }
          if (e.type === 'unretire') {
            if (!retired[e.player]) { ignored.push([e.id, 'not retired']); return; }
            unretire(e.player);
            return;
          }
          unretire(e.player);
          var prev = {};
          settled[e.player] = settled[e.player] || {};
          for (var rh = e.after + 1; rh <= 18; rh++) {
            if (settled[e.player][rh]) prev[rh] = settled[e.player][rh];
            settled[e.player][rh] = { v: 0, ts: e.ts, by: e.by, retired: true };
          }
          retired[e.player] = { after: e.after, by: e.by, ts: e.ts, prev: prev };
          return;

        case 'submit':
          g = groups[e.group];
          if (!g) { ignored.push([e.id, 'unknown group']); return; }
          var problem = cardProblems(g, copies, settled, retired)[0];
          if (problem) { ignored.push([e.id, 'not ready: ' + problem]); return; }
          g.submitted = true; g.submittedBy = e.by; g.submittedAt = e.ts;
          return;

        case 'unsubmit':
          g = groups[e.group];
          if (!g || !isAdmin(round, e.by)) { ignored.push([e.id, 'admins only']); return; }
          g.submitted = false;
          return;

        case 'results':
          if (!isAdmin(round, e.by)) { ignored.push([e.id, 'admins only']); return; }
          requests.push({ id: e.id, by: e.by, ts: e.ts, mode: e.mode, target: e.target || null });
          return;

        case 'draw':
          if (!isAdmin(round, e.by)) { ignored.push([e.id, 'admins only']); return; }
          draws.push({ id: e.id, by: e.by, ts: e.ts });
          return;

        case 'live':
          // Admin tab (9 Dec): which comp the phones show - the next scheduled comp, a practice round,
          // or this comp cancelled. The PC acts on it.
          if (!isAdmin(round, e.by)) { ignored.push([e.id, 'admins only']); return; }
          if (['next', 'practice', 'cancel', 'uncancel'].indexOf(e.mode) < 0) { ignored.push([e.id, 'bad live']); return; }
          lives.push({ id: e.id, by: e.by, ts: e.ts, mode: e.mode });
          return;

        case 'fix':
          // An admin corrects a hole on a submitted card, at the player's request (9 Dec). Beats
          // everything (pick-ups, the own-score rule); listed in the results email.
          if (!isAdmin(round, e.by)) { ignored.push([e.id, 'admins only']); return; }
          if (!players[e.player] || !(Number.isInteger(e.hole) && e.hole >= 1 && e.hole <= 18) || !(Number.isInteger(e.strokes) && e.strokes >= 0 && e.strokes <= 15)) { ignored.push([e.id, 'bad fix']); return; }
          g = groupOf(e.player);
          if (!g || !g.submitted) { ignored.push([e.id, 'only a submitted card can be corrected']); return; }
          var before = holeValues(e.player, e.hole, copies, settled).vals;
          copies[e.player] = copies[e.player] || {};
          copies[e.player][e.hole] = {};
          settled[e.player] = settled[e.player] || {};
          settled[e.player][e.hole] = { v: e.strokes, ts: e.ts, by: e.by, fix: true };
          fixes.push({ id: e.id, player: e.player, hole: e.hole, from: before.length === 1 ? before[0] : null, to: e.strokes, by: e.by, ts: e.ts });
          return;

        case 'search':
          if (!players[e.player] || !players[e.by] || !(typeof e.hole === 'number' && e.hole >= 1 && e.hole <= 18) || !e.sid) { ignored.push([e.id, 'bad search']); return; }
          searchStarts.push({ sid: e.sid, player: e.player, hole: e.hole, ts: e.ts, by: e.by });
          return;

        case 'searchend':
          if (!e.sid || typeof e.secs !== 'number') { ignored.push([e.id, 'bad search end']); return; }
          if (!(e.sid in searchEnds)) searchEnds[e.sid] = Math.max(0, Math.min(SEARCH_SECS, Math.round(e.secs)));
          return;

        default:
          ignored.push([e.id, 'unknown type']);
      }
    });

    // The agreed card for every player, and any holes where phones disagree.
    var cards = {};
    Object.keys(players).forEach(function (pid) {
      var holes = [], conflicts = {};
      for (var h = 1; h <= 18; h++) {
        var hv = holeValues(pid, h, copies, settled);
        if (hv.vals.length === 1) holes.push(hv.vals[0]);
        else { holes.push(null); if (hv.vals.length > 1) conflicts[h] = hv.live; }
      }
      cards[pid] = { holes: holes, conflicts: conflicts, copies: copies[pid] || {}, settled: settled[pid] || {} };
    });

    var groupList = order.map(function (k) {
      var g = groups[k];
      return { key: g.key, time: g.time, players: g.players, confirmed: g.confirmed,
               confirmedBy: g.confirmedBy, submitted: g.submitted, submittedBy: g.submittedBy,
               skipped: g.players.filter(function (p) { return g.skipped[p] || retired[p]; }),
               problems: g.submitted ? [] : cardProblems(g, copies, settled, retired) };
    });
    var playing = [];
    groupList.forEach(function (g) { playing = playing.concat(g.players); });
    var outstanding = groupList.filter(function (g) { return g.players.length && !g.submitted; })
                               .map(function (g) { return g.key; });

    var retiredOut = {};
    Object.keys(retired).forEach(function (p) { retiredOut[p] = { after: retired[p].after, by: retired[p].by, ts: retired[p].ts }; });

    var searches = [];
    searchStarts.forEach(function (st) {           // already in time order
      for (var i = 0; i < searches.length; i++) {
        var x = searches[i];
        // Same ball if it's the same player's and that search is still running (not yet stopped or
        // run out) – whatever hole each phone was showing. The first phone's hole is kept.
        var stopAt = SEARCH_SECS;
        x.sids.forEach(function (sid) { if (sid in searchEnds) stopAt = Math.min(stopAt, searchEnds[sid]); });
        if (x.player === st.player && st.ts - x.start <= stopAt * 1000) {
          if (x.sids.indexOf(st.sid) < 0) x.sids.push(st.sid);
          if (x.by.indexOf(st.by) < 0) x.by.push(st.by);
          return;
        }
      }
      searches.push({ id: st.sid, player: st.player, hole: st.hole, start: st.ts, by: [st.by], sids: [st.sid] });
    });
    searches.forEach(function (x) {
      var ends = x.sids.filter(function (sid) { return sid in searchEnds; }).map(function (sid) { return searchEnds[sid]; });
      x.ended = ends.length > 0;
      x.secs = ends.length ? Math.max.apply(null, ends) : null;
    });

    return {
      round: round.id,
      groups: groupList,
      cards: cards,
      bbm: Object.keys(bbm).filter(function (p) { return bbm[p].in; }),
      bbmDetail: bbm,
      noShows: Object.keys(noShows),
      late: Object.keys(late),
      playing: playing,
      allIn: playing.length > 0 && outstanding.length === 0,
      outstanding: outstanding,
      requests: requests,
      draws: draws,
      lives: lives,
      fixes: fixes,
      searches: searches,
      retired: retiredOut,
      ignored: ignored
    };
  }

  function isPickup(settled, pid, h) {
    var st = (settled[pid] || {})[h];
    return !!(st && st.pickup);
  }

  /** The scores that count for one hole: a settled score plus any copies entered after it. */
  function holeValues(pid, h, copies, settled) {
    var c = ((copies[pid] || {})[h]) || {};
    var st = ((settled[pid] || {})[h]) || null;
    var live = {};
    Object.keys(c).forEach(function (by) { if (!st || c[by].ts > st.ts) live[by] = c[by].v; });
    var vals = Object.keys(live).map(function (k) { return live[k]; });
    if (st) vals.push(st.v);
    return { vals: uniq(vals), live: live, settled: st };
  }

  /** Why a group can't submit yet (empty list = ready). */
  function cardProblems(g, copies, settled, retired) {
    var out = [];
    if (!g.players.length) return out;
    settled = settled || {};
    retired = retired || {};
    g.players.forEach(function (pid) {
      var missing = [], clash = [];
      for (var h = 1; h <= 18; h++) {
        var vals = holeValues(pid, h, copies, settled).vals;
        if (vals.length === 0) missing.push(h);
        else if (vals.length > 1) clash.push(h);
      }
      if (clash.length) out.push(pid + ': phones disagree on hole ' + clash.join(', '));
      if (missing.length) out.push(pid + ': no score on hole ' + missing.join(', '));
    });
    // Every phone in the group must have the whole card (a settled hole counts for everyone).
    g.players.forEach(function (phone) {
      if ((g.skipped || {})[phone] || retired[phone]) return;   // a retired player's phone isn't waited for
      var waiting = [];
      for (var h = 1; h <= 18; h++) {
        var gap = g.players.some(function (pid) {
          var hv = holeValues(pid, h, copies, settled);
          return !hv.settled && hv.live[phone] === undefined;
        });
        if (gap) waiting.push(h);
      }
      if (waiting.length) out.push('waiting for ' + phone + '\'s phone: hole ' + waiting.join(', '));
    });
    return out;
  }

  function uniq(a) {
    var seen = {}, out = [];
    a.forEach(function (v) { var k = String(v); if (!seen[k]) { seen[k] = 1; out.push(v); } });
    return out;
  }

  // ------------------------------------------------------------------ scoring helpers
  /** Shots received on a hole: the same banding the league uses. */
  function shotsOnHole(playingHcp, si) {
    if (playingHcp < 0) {
      var plus = -playingHcp;
      return si > 18 - plus ? -1 : 0;
    }
    var full = Math.floor(playingHcp / 18), rem = playingHcp - full * 18;
    return full + (si <= rem ? 1 : 0);
  }

  /** Stableford points for one hole (0 strokes = picked up = 0 points). */
  function points(strokes, par, shots) {
    if (strokes === null || strokes === undefined || strokes === 0) return 0;
    return Math.max(0, par + shots - strokes + 2);
  }

  return { derive: derive, cardProblems: cardProblems, shotsOnHole: shotsOnHole, points: points,
           isAdmin: isAdmin };
})();

if (typeof module !== 'undefined') module.exports = HA;
