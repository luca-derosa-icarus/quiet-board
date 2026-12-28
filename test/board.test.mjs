import { test } from "node:test";
import assert from "node:assert/strict";
import {
	parseBoard,
	freshness,
	showItemChip,
	asOfToMs,
	formatAge,
	chipText,
	formatClock,
	formatShortDate,
	formatNum,
	formatSignedNum,
	boardStale,
	boardFromFuture,
	sparkBounds,
	sparkStats,
	nearestPointIndex,
	blockIdClass,
	summarizeRanges,
	parseLeadingNumber,
	selectRanges,
	MAX_POINTS,
} from "../src/board.ts";

const H = 3600 * 1000;
const D = 24 * H;

function board(blocks, extra = {}) {
	return JSON.stringify({ spec: "quiet-board/1", title: "T", written_at: "2026-01-10T12:00:00Z", blocks, ...extra });
}

test("a fresh item is not fogged and shows its age", () => {
	const now = Date.parse("2026-01-10T14:00:00Z");
	const f = freshness(undefined, { as_of: "2026-01-10T12:00:00Z", stale_after: 86400 }, "UTC", now);
	assert.equal(f.stale, false);
	assert.equal(chipText(f), "2 h");
});

test("a stale item is fogged with an unknown chip", () => {
	const now = Date.parse("2026-01-10T15:00:00Z");
	const f = freshness({ as_of: "2026-01-10T12:00:00Z", stale_after: 3600 }, { as_of: "2026-01-10T14:59:00Z" }, "UTC", now);
	assert.equal(f.stale, true);
	assert.equal(chipText(f), "unknown · 3 h");
});

test("a stale block fogs an item that has no stamp of its own", () => {
	const now = Date.parse("2026-01-20T12:00:00Z");
	const block = { as_of: "2026-01-10T12:00:00Z", stale_after: 86400 };
	const f = freshness({}, block, "UTC", now);
	assert.equal(f.stale, true);
	assert.equal(chipText(f), "unknown · 10 d");
});

test("an item's own as_of beats its block's", () => {
	const now = Date.parse("2026-01-20T12:00:00Z");
	const block = { as_of: "2026-01-10T12:00:00Z", stale_after: 86400 };
	const f = freshness({ as_of: "2026-01-20T11:00:00Z" }, block, "UTC", now);
	assert.equal(f.stale, false);
	assert.equal(chipText(f), "1 h");
});

test("an item's own stale_after beats its block's", () => {
	const now = Date.parse("2026-01-10T14:00:00Z");
	const block = { as_of: "2026-01-10T12:00:00Z", stale_after: 86400 };
	assert.equal(freshness({ stale_after: 60 }, block, "UTC", now).stale, true);
});

test("no stale_after anywhere means never stale", () => {
	const now = Date.parse("2030-01-01T00:00:00Z");
	assert.equal(freshness({}, { as_of: "2026-01-10T12:00:00Z" }, "UTC", now).stale, false);
});

test("a YYYY-MM-DD date is end of day in the given zone", () => {
	// Rome is UTC+1 in January: 23:59:59 local is 22:59:59Z.
	assert.equal(asOfToMs("2026-01-10", "Europe/Rome"), Date.parse("2026-01-10T22:59:59Z"));
	// UTC+2 in summer (CEST): 21:59:59Z.
	assert.equal(asOfToMs("2026-07-10", "Europe/Rome"), Date.parse("2026-07-10T21:59:59Z"));
	// West of UTC: New York in January is UTC-5, so 04:59:59Z the next day.
	assert.equal(asOfToMs("2026-01-10", "America/New_York"), Date.parse("2026-01-11T04:59:59Z"));
	// The DST change day itself (Rome springs forward 2026-03-29, ending at UTC+2).
	assert.equal(asOfToMs("2026-03-29", "Europe/Rome"), Date.parse("2026-03-29T21:59:59Z"));
});

test("a date-only as_of is still fresh during its own day", () => {
	const now = Date.parse("2026-01-10T22:00:00Z"); // 23:00 in Rome
	const f = freshness({ as_of: "2026-01-10", stale_after: 0 }, { as_of: "2026-01-01" }, "Europe/Rome", now);
	assert.equal(f.stale, false);
	assert.equal(chipText(f), "0 m");
});

test("age chip formatting", () => {
	assert.equal(formatAge(0), "0 m");
	assert.equal(formatAge(45 * 60000), "45 m");
	assert.equal(formatAge(59 * 60000 + 59000), "59 m");
	assert.equal(formatAge(H), "1 h");
	assert.equal(formatAge(3 * H + 20 * 60000), "3 h");
	assert.equal(formatAge(47 * H + 59 * 60000), "47 h");
	assert.equal(formatAge(2 * D), "2 d");
	assert.equal(formatAge(12 * D + 5 * H), "12 d");
	assert.equal(formatAge(-5000), "0 m");
});

test("an as_of up to an hour in the future counts as age zero", () => {
	const now = Date.parse("2026-01-10T12:00:00Z");
	const f = freshness(undefined, { as_of: "2026-01-10T12:59:00Z", stale_after: 1 }, "UTC", now);
	assert.deepEqual(f, { ageMs: 0, stale: false });
});

test("an item as_of more than an hour in the future is fogged", () => {
	const now = Date.parse("2026-01-10T12:00:00Z");
	const block = { as_of: "2026-01-10T11:00:00Z", stale_after: 86400 };
	const f = freshness({ as_of: "2026-01-10T13:01:00Z" }, block, "UTC", now);
	assert.deepEqual(f, { ageMs: null, stale: true });
	assert.equal(chipText(f), "unknown");
	// A date-only stamp for tomorrow is far ahead; today's date at noon is not.
	assert.equal(freshness({ as_of: "2026-01-11" }, block, "UTC", now).stale, true);
	assert.deepEqual(freshness({ as_of: "2026-01-10" }, block, "UTC", now), { ageMs: 0, stale: false });
	// Tomorrow's date counts as ahead only until the last hour before its midnight.
	assert.equal(freshness({ as_of: "2026-01-11" }, block, "UTC", Date.parse("2026-01-10T23:30:00Z")).stale, false);
});

test("a board written more than an hour in the future is stale", () => {
	const r = parseBoard(board([], { written_at: "2026-01-10T14:00:00Z" }));
	const soon = Date.parse("2026-01-10T13:30:00Z");
	const early = Date.parse("2026-01-10T12:30:00Z");
	assert.equal(boardFromFuture(r.board, soon), false);
	assert.equal(boardStale(r.board, soon), false);
	assert.equal(boardFromFuture(r.board, early), true);
	assert.equal(boardStale(r.board, early), true); // no stale_after needed
});

test("impossible dates are unreadable, not rolled over", () => {
	for (const s of ["2026-02-30", "2026-13-45", "2026-00-10", "2025-02-29", "2026-02-30T10:00:00Z", "2026-13-01T00:00:00Z"]) {
		assert.ok(Number.isNaN(asOfToMs(s, "UTC")), s);
		assert.equal(chipText(freshness({ as_of: s }, { as_of: "2026-01-10" }, "UTC", Date.now())), "unknown", s);
	}
	assert.equal(asOfToMs("2028-02-29", "UTC"), Date.parse("2028-02-29T23:59:59Z")); // a real leap day
	assert.equal(parseBoard(board([], { written_at: "2026-02-30T12:00:00Z" })).reason, "format");
});

test("a leading byte-order mark is ignored", () => {
	const r = parseBoard("﻿" + board([]));
	assert.equal(r.ok, true);
});

test("a huge spark is capped to the newest points and its bounds never throw", () => {
	const start = Date.parse("2020-01-01T00:00:00Z");
	const n = 300000;
	const points = [];
	for (let i = 0; i < n; i++) points.push([new Date(start + i * 60000).toISOString(), i]);
	const r = parseBoard(board([{ id: "s", kind: "spark", title: "S", as_of: "2026-01-10", value: "1", points }]));
	const kept = r.board.blocks[0].points;
	assert.equal(kept.length, MAX_POINTS);
	assert.equal(kept[0][1], n - MAX_POINTS);
	assert.equal(kept[kept.length - 1][1], n - 1);
	// The bounds loop handles far more than the cap without a RangeError.
	const big = points.map((p, i) => [start + i, i]);
	assert.deepEqual(sparkBounds(big), { t0: start, t1: start + n - 1, v0: 0, v1: n - 1 });
});

test("block ids become a sanitised class", () => {
	assert.equal(blockIdClass("money"), "qb-block-id-money");
	assert.equal(blockIdClass("Feeds_2 x/y"), "qb-block-id-feeds-2-x-y");
	assert.equal(blockIdClass("#3"), "qb-block-id--3");
});

test("an unreadable as_of is fogged with a bare unknown chip", () => {
	const f = freshness({ as_of: "yesterday" }, { as_of: "2026-01-10T12:00:00Z" }, "UTC", Date.now());
	assert.equal(f.stale, true);
	assert.equal(chipText(f), "unknown");
});

test("an unknown block kind becomes a note, not a crash", () => {
	const r = parseBoard(board([{ id: "x", kind: "pie", title: "Pie", as_of: "2026-01-10" }]));
	assert.equal(r.ok, true);
	assert.deepEqual(r.board.blocks[0], { kind: "note", id: "x", title: "Pie", message: "unknown block kind" });
});

test("a block with no as_of is a format error for that block only", () => {
	const r = parseBoard(
		board([
			{ id: "a", kind: "lines", title: "A", items: [] },
			{ id: "b", kind: "lines", title: "B", as_of: "2026-01-10", items: [{ text: "hi" }] },
		]),
	);
	assert.equal(r.ok, true);
	assert.equal(r.board.blocks[0].kind, "note");
	assert.equal(r.board.blocks[0].message, "block has no as_of");
	assert.equal(r.board.blocks[1].kind, "lines");
	assert.equal(r.board.blocks[1].items[0].tone, "neutral");
});

test("a wrong spec is refused plainly", () => {
	const r = parseBoard(JSON.stringify({ spec: "quiet-board/2", written_at: "2026-01-10T12:00:00Z", blocks: [] }));
	assert.equal(r.ok, false);
	assert.equal(r.reason, "spec");
	assert.match(r.message, /quiet-board\/2/);
	assert.equal(parseBoard(JSON.stringify({ written_at: "2026-01-10T12:00:00Z", blocks: [] })).reason, "spec");
});

test("a half-written file returns a parse failure instead of throwing", () => {
	const full = board([{ id: "a", kind: "lines", title: "A", as_of: "2026-01-10", items: [] }]);
	for (const cut of [0, 1, 20, full.length - 1]) {
		const r = parseBoard(full.slice(0, cut));
		assert.equal(r.ok, false);
		assert.equal(r.reason, "json");
	}
});

test("missing written_at or blocks is a format failure", () => {
	assert.equal(parseBoard(JSON.stringify({ spec: "quiet-board/1", blocks: [] })).reason, "format");
	assert.equal(parseBoard(JSON.stringify({ spec: "quiet-board/1", written_at: "2026-01-10T12:00:00Z" })).reason, "format");
	assert.equal(parseBoard("[]").reason, "format");
	assert.equal(parseBoard("null").reason, "format");
});

test("an empty blocks array is a valid board", () => {
	const r = parseBoard(board([]));
	assert.equal(r.ok, true);
	assert.equal(r.board.blocks.length, 0);
});

test("spark points keep only well-formed pairs", () => {
	const r = parseBoard(
		board([
			{
				id: "s", kind: "spark", title: "S", as_of: "2026-01-10", value: "1", tone: "up",
				points: [["2026-01-01T00:00:00Z", 1], ["bad", 2], ["2026-01-02T00:00:00Z", "3"], ["2026-01-03T00:00:00Z", 4]],
			},
		]),
	);
	assert.deepEqual(r.board.blocks[0].points.map((p) => p[1]), [1, 4]);
});

test("range items clamp to the bar, and an unusable position becomes null", () => {
	const r = parseBoard(
		board([
			{
				id: "z", kind: "range", title: "Z", as_of: "2026-01-10", edge: 0.9, legend: "dot today",
				items: [
					{ label: "A", pos: 0.25, mark: 0.6, value: "25%", note: "x", tone: "warn" },
					{ label: "B", pos: 1.4, mark: -2 },
					{ label: "C", pos: "half", mark: "no" },
					{ label: "D", pos: NaN },
				],
			},
		]),
	);
	assert.equal(r.ok, true);
	const b = r.board.blocks[0];
	assert.equal(b.kind, "range");
	assert.equal(b.edge, 0.5);
	assert.equal(b.legend, "dot today");
	assert.deepEqual(b.items.map((i) => [i.pos, i.mark]), [[0.25, 0.6], [1, 0], [null, undefined], [null, undefined]]);
	assert.equal(b.items[0].tone, "warn");
	assert.equal(b.items[1].tone, "neutral");
});

test("a range block with no edge draws no shaded ends", () => {
	const r = parseBoard(board([{ id: "z", kind: "range", title: "Z", as_of: "2026-01-10", items: [] }]));
	assert.equal(r.board.blocks[0].edge, 0);
	assert.equal(r.board.blocks[0].items.length, 0);
});

test("an unknown tone falls back to neutral and an invalid tz to the machine zone", () => {
	const r = parseBoard(
		board([{ id: "a", kind: "lines", title: "A", as_of: "2026-01-10", items: [{ text: "x", tone: "purple" }] }], {
			tz: "Mars/Olympus",
		}),
	);
	assert.equal(r.board.blocks[0].items[0].tone, "neutral");
	assert.equal(r.board.tz, undefined);
});

test("written time shows a clock today and a date otherwise, and board staleness", () => {
	const written = Date.parse("2026-01-10T18:12:00Z");
	assert.equal(formatClock(written, "Europe/Rome", Date.parse("2026-01-10T20:12:00Z")), "19:12");
	assert.equal(formatClock(written, "Europe/Rome", Date.parse("2026-01-12T20:12:00Z")), "2026-01-10 19:12");
	const r = parseBoard(board([], { stale_after: 3600 }));
	assert.equal(boardStale(r.board, Date.parse("2026-01-10T12:30:00Z")), false);
	assert.equal(boardStale(r.board, Date.parse("2026-01-10T13:30:00Z")), true);
});

test("card emphasis parses hero and drops unknown values", () => {
	const r = parseBoard(
		board([
			{
				id: "c", kind: "cards", title: "C", as_of: "2026-01-10T12:00:00Z",
				items: [
					{ label: "Top", value: "100", emphasis: "hero" },
					{ label: "Normal", value: "50", emphasis: "giant" },
					{ label: "Plain", value: "25" },
				],
			},
		]),
	);
	assert.equal(r.ok, true);
	assert.deepEqual(r.board.blocks[0].items.map((i) => i.emphasis), ["hero", undefined, undefined]);
});

test("showItemChip hides redundant chips matching the block and shows differences", () => {
	const block = { ageMs: 3600000, stale: false };
	assert.equal(showItemChip({}, block, block), false);
	assert.equal(showItemChip({ as_of: "2026-01-10T12:00:00Z" }, { ageMs: 3600000, stale: false }, block), false);
	assert.equal(showItemChip({ as_of: "2026-01-09T12:00:00Z" }, { ageMs: 25 * 3600000, stale: false }, block), true);
	assert.equal(showItemChip({}, { ageMs: 3600000, stale: true }, block), true);
});

test("sparkStats and number/date formatting compute window metrics safely", () => {
	assert.equal(sparkStats([]), null);
	const t0 = Date.parse("2026-01-01T12:00:00Z");
	const t1 = Date.parse("2026-01-11T12:00:00Z");
	const s = sparkStats([[t0, 1000], [t0 + 2 * D, 900], [t1, 1150]]);
	assert.deepEqual(s, { count: 3, first: 1000, last: 1150, min: 900, max: 1150, delta: 150, pct: 15, spanDays: 10, tone: "up" });
	assert.equal(formatNum(5432.1), "5,432.10");
	assert.equal(formatSignedNum(150), "+150.00");
	assert.equal(formatSignedNum(-12.5, 1), "-12.5");
	assert.equal(formatSignedNum(0), "0.00");
	assert.equal(formatShortDate(t0, "UTC"), "1 Jan");
	assert.equal(formatShortDate(t0, "UTC", true), "1 Jan 12:00");
});

test("nearestPointIndex picks the closest timestamp across width", () => {
	const t0 = Date.parse("2026-01-01T00:00:00Z");
	const pts = [[t0, 1], [t0 + D, 2], [t0 + 4 * D, 3]];
	assert.equal(nearestPointIndex(pts, 0, 100), 0);
	assert.equal(nearestPointIndex(pts, 24, 100), 1);
	assert.equal(nearestPointIndex(pts, 90, 100), 2);
	assert.equal(nearestPointIndex([[t0, 1]], 50, 100), 0);
});

test("range summary, value parsing, filtering and sorting work deterministically", () => {
	const items = [
		{ label: "ZETA", pos: 0.9, value: "+12.5%", tone: "up" },
		{ label: "ALFA", pos: 0.1, value: "-40.0%", tone: "down" },
		{ label: "MID", pos: 0.5, value: "-5.0%", tone: "down" },
		{ label: "NOPE", pos: null, value: undefined, note: "missing", tone: "warn" },
	];
	assert.deepEqual(summarizeRanges(items, 0.15), { total: 4, placed: 3, low: 1, high: 1, unplaced: 1 });
	assert.equal(parseLeadingNumber("+12.5%"), 12.5);
	assert.equal(parseLeadingNumber("-1,234.50 EUR"), -1234.5);
	assert.equal(parseLeadingNumber("P&L ?"), null);

	const all = selectRanges(items, "all", "file", 0.15);
	assert.deepEqual(all.bars.map((i) => i.label), ["ZETA", "ALFA", "MID"]);
	assert.deepEqual(all.unplaced.map((i) => i.label), ["NOPE"]);

	assert.deepEqual(selectRanges(items, "low", "file", 0.15).bars.map((i) => i.label), ["ALFA"]);
	assert.deepEqual(selectRanges(items, "high", "file", 0.15).bars.map((i) => i.label), ["ZETA"]);
	assert.deepEqual(selectRanges(items, "unplaced", "file", 0.15).bars.length, 0);
	assert.deepEqual(selectRanges(items, "unplaced", "file", 0.15).unplaced.map((i) => i.label), ["NOPE"]);

	assert.deepEqual(selectRanges(items, "all", "pos-asc", 0.15).bars.map((i) => i.label), ["ALFA", "MID", "ZETA"]);
	assert.deepEqual(selectRanges(items, "all", "pos-desc", 0.15).bars.map((i) => i.label), ["ZETA", "MID", "ALFA"]);
	assert.deepEqual(selectRanges(items, "all", "val-desc", 0.15).bars.map((i) => i.label), ["ZETA", "MID", "ALFA"]);
	assert.deepEqual(selectRanges(items, "all", "val-asc", 0.15).bars.map((i) => i.label), ["ALFA", "MID", "ZETA"]);
	assert.deepEqual(selectRanges(items, "all", "label", 0.15).bars.map((i) => i.label), ["ALFA", "MID", "ZETA"]);
});
