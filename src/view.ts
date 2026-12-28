import { FileView, TFile, TAbstractFile, WorkspaceLeaf } from "obsidian";
import {
	Block,
	Board,
	CardItem,
	CardsBlock,
	Freshness,
	LinesBlock,
	RangeBlock,
	RangeFilter,
	RangeItem,
	RangeSort,
	SparkBlock,
	Tone,
	blockIdClass,
	boardFromFuture,
	boardStale,
	chipText,
	formatAge,
	formatClock,
	formatNum,
	formatShortDate,
	formatSignedNum,
	freshness,
	nearestPointIndex,
	parseBoard,
	selectRanges,
	showItemChip,
	sparkBounds,
	sparkStats,
	summarizeRanges,
} from "./board";

export const VIEW_TYPE_BOARD = "quiet-board-view";

const TICK_MS = 60 * 1000;

interface ReadError {
	atMs: number;
	reason: "json" | "spec" | "format" | "io";
	message: string;
}

interface RangeViewState {
	filter: RangeFilter;
	sort: RangeSort;
	expanded: Set<string>;
}

/**
 * Read-only view of a `.board` file. A FileView rather than a TextFileView,
 * so Obsidian never tries to save the file back. The file is re-read when the
 * vault reports it modified (or re-created); a one-minute timer only redraws
 * ages and fog from the data already read.
 */
export class BoardView extends FileView {
	private lastGood: Board | null = null;
	private error: ReadError | null = null;
	private readSeq = 0;
	private collapsed = new Set<string>();
	private rangeState = new Map<string, RangeViewState>();

	constructor(leaf: WorkspaceLeaf) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_BOARD;
	}

	getIcon(): string {
		return "layout-dashboard";
	}

	getDisplayText(): string {
		return this.file?.basename ?? "Quiet Board";
	}

	canAcceptExtension(extension: string): boolean {
		return extension === "board";
	}

	onload(): void {
		super.onload();
		const onChange = (f: TAbstractFile) => {
			if (this.file && f instanceof TFile && f.path === this.file.path) void this.reload();
		};
		this.registerEvent(this.app.vault.on("modify", onChange));
		this.registerEvent(this.app.vault.on("create", onChange));
		this.registerInterval(window.setInterval(() => this.draw(), TICK_MS));
	}

	async onLoadFile(file: TFile): Promise<void> {
		this.lastGood = null;
		this.error = null;
		this.collapsed.clear();
		this.rangeState.clear();
		await this.reload();
	}

	async onUnloadFile(file: TFile): Promise<void> {
		this.readSeq++;
		this.lastGood = null;
		this.error = null;
		this.collapsed.clear();
		this.rangeState.clear();
		this.contentEl.empty();
	}

	private getRangeState(id: string): RangeViewState {
		let s = this.rangeState.get(id);
		if (!s) {
			s = { filter: "all", sort: "file", expanded: new Set() };
			this.rangeState.set(id, s);
		}
		return s;
	}

	private async reload(): Promise<void> {
		const file = this.file;
		if (!file) return;
		const seq = ++this.readSeq;
		let text: string;
		try {
			text = await this.app.vault.read(file);
		} catch (e) {
			if (seq !== this.readSeq) return;
			this.error = { atMs: Date.now(), reason: "io", message: e instanceof Error ? e.message : String(e) };
			this.draw();
			return;
		}
		if (seq !== this.readSeq) return; // a newer read has started
		const result = parseBoard(text);
		if (result.ok) {
			this.lastGood = result.board;
			this.error = null;
		} else {
			this.error = { atMs: Date.now(), reason: result.reason, message: result.message };
		}
		this.draw();
	}

	private draw(): void {
		const el = this.contentEl;
		el.empty();
		const root = el.createDiv({ cls: "qb-board" });
		const now = Date.now();
		const board = this.lastGood;
		const name = this.file?.name ?? "the file";

		if (this.error) {
			const at = formatClock(this.error.atMs, board?.tz, now);
			const lead =
				this.error.reason === "spec"
					? `${name}: ${this.error.message}`
					: `couldn't read ${name} at ${at}`;
			const tail = board ? "; showing the last good board" : "";
			root.createDiv({ cls: "qb-error", text: lead + tail });
		}
		if (!board) return;

		const forceFog = this.error !== null;
		const stale = boardStale(board, now);
		const future = boardFromFuture(board, now);
		const body = root.createDiv({ cls: stale ? "qb-body qb-dimmed" : "qb-body" });

		const header = body.createDiv({ cls: "qb-header" });
		const titleWrap = header.createDiv({ cls: "qb-title-wrap" });
		const dotCls = forceFog
			? "qb-status-dot qb-status-dot-fog"
			: stale || future
				? "qb-status-dot qb-status-dot-warn"
				: "qb-status-dot qb-status-dot-ok";
		titleWrap.createSpan({ cls: dotCls, attr: { "aria-hidden": "true" } });
		titleWrap.createEl("h2", { cls: "qb-title", text: board.title || this.getDisplayText() });

		const written = formatClock(board.writtenMs, board.tz, now);
		const when = future ? "in the future" : `${formatAge(Math.max(0, now - board.writtenMs))} ago`;
		header.createDiv({ cls: "qb-written", text: `written ${written} · ${when}` });
		if (future) {
			body.createDiv({ cls: "qb-stale-note", text: "This board is stamped in the future; the writer's clock may be wrong." });
		} else if (stale) {
			body.createDiv({ cls: "qb-stale-note", text: "This board is older than its stale_after; its writer may have stopped." });
		}

		if (board.blocks.length === 0) {
			body.createDiv({ cls: "qb-muted", text: "No blocks." });
		}
		for (const block of board.blocks) this.drawBlock(body, block, board, now, forceFog);
	}

	private drawBlock(parent: HTMLElement, block: Block, board: Board, now: number, forceFog: boolean): void {
		const isCollapsed = this.collapsed.has(block.id);
		const cls = `qb-block qb-block-${block.kind} ${blockIdClass(block.id)}${isCollapsed ? " qb-block-collapsed" : ""}`;
		const section = parent.createDiv({ cls });
		const head = section.createDiv({ cls: "qb-block-head" });
		const titleBtn = head.createEl("button", {
			cls: "qb-block-toggle",
			attr: { type: "button", "aria-expanded": String(!isCollapsed) },
		});
		titleBtn.createSpan({ cls: "qb-chevron", text: isCollapsed ? "▸" : "▾", attr: { "aria-hidden": "true" } });
		titleBtn.createSpan({ cls: "qb-block-title", text: block.title || block.id });
		titleBtn.addEventListener("click", () => {
			if (this.collapsed.has(block.id)) this.collapsed.delete(block.id);
			else this.collapsed.add(block.id);
			this.draw();
		});

		if (block.kind === "note") {
			if (!isCollapsed) section.createDiv({ cls: "qb-note", text: block.message });
			return;
		}

		const bf = freshness(undefined, block, board.tz, now, forceFog);
		const headRight = head.createDiv({ cls: "qb-block-head-right" });
		if (block.kind === "range" && block.items.length > 0) {
			const s = summarizeRanges(block.items, block.edge);
			const parts: string[] = [];
			if (s.low > 0) parts.push(`${s.low} low`);
			if (s.high > 0) parts.push(`${s.high} high`);
			if (s.unplaced > 0) parts.push(`${s.unplaced} unplaced`);
			if (parts.length > 0) headRight.createDiv({ cls: "qb-head-summary", text: parts.join(" · ") });
		}
		chip(headRight, bf);

		if (isCollapsed) return;

		if (block.kind === "cards") this.drawCards(section, block, board, bf, now, forceFog);
		else if (block.kind === "lines") this.drawLines(section, block, board, now, forceFog);
		else if (block.kind === "range") this.drawRange(section, block, board, now, forceFog);
		else this.drawSpark(section, block, bf, board.tz);
	}

	private drawCards(
		section: HTMLElement,
		block: CardsBlock,
		board: Board,
		blockF: Freshness,
		now: number,
		forceFog: boolean,
	): void {
		if (block.items.length === 0) {
			section.createDiv({ cls: "qb-muted", text: "No items." });
			return;
		}
		const heroes = block.items.filter((it) => it.emphasis === "hero");
		const rest = block.items.filter((it) => it.emphasis !== "hero");
		if (heroes.length > 0) {
			const heroGrid = section.createDiv({ cls: "qb-cards qb-cards-hero" });
			for (const item of heroes) this.drawCard(heroGrid, item, block, board, blockF, now, forceFog, true);
		}
		if (rest.length > 0) {
			const grid = section.createDiv({ cls: "qb-cards" });
			for (const item of rest) this.drawCard(grid, item, block, board, blockF, now, forceFog, false);
		}
	}

	private drawCard(
		grid: HTMLElement,
		item: CardItem,
		block: CardsBlock,
		board: Board,
		blockF: Freshness,
		now: number,
		forceFog: boolean,
		hero: boolean,
	): void {
		const f = freshness(item, block, board.tz, now, forceFog);
		const accent = f.stale ? "fog" : item.tone;
		const card = grid.createDiv({
			cls: `qb-card${hero ? " qb-card-hero" : ""} qb-card-accent-${accent}`,
		});
		const top = card.createDiv({ cls: "qb-card-top" });
		top.createDiv({ cls: "qb-label", text: item.label });
		if (showItemChip(item, f, blockF)) chip(top, f);

		// The tone describes movement: it colours the delta when there is one,
		// otherwise the value.
		const valueTone = item.delta ? "neutral" : item.tone;
		card.createDiv({ cls: figureClasses(hero ? "qb-value qb-value-hero" : "qb-value", valueTone, f), text: item.value });
		if (item.delta) {
			card.createDiv({ cls: figureClasses("qb-delta-pill", item.tone, f), text: item.delta });
		}
		if (item.note) card.createDiv({ cls: "qb-card-note", text: item.note });
	}

	private drawLines(section: HTMLElement, block: LinesBlock, board: Board, now: number, forceFog: boolean): void {
		if (block.items.length === 0) {
			section.createDiv({ cls: "qb-muted", text: block.empty ?? "Nothing here." });
			return;
		}
		const list = section.createDiv({ cls: "qb-lines" });
		for (const item of block.items) {
			const f = freshness(item, block, board.tz, now, forceFog);
			const row = list.createDiv({ cls: "qb-line" });
			row.createDiv({ cls: figureClasses("qb-line-text", item.tone, f), text: item.text });
			chip(row, f);
		}
	}

	private drawRange(section: HTMLElement, block: RangeBlock, board: Board, now: number, forceFog: boolean): void {
		if (block.items.length === 0) {
			section.createDiv({ cls: "qb-muted", text: block.empty ?? "Nothing here." });
			return;
		}
		// The legend sits above the bars, so it is read before them (Luca 2026-11-09).
		if (block.legend) section.createDiv({ cls: "qb-range-legend", text: block.legend });

		const state = this.getRangeState(block.id);
		const summary = summarizeRanges(block.items, block.edge);
		const toolbar = section.createDiv({ cls: "qb-range-toolbar" });
		const filters = toolbar.createDiv({ cls: "qb-pill-group" });
		const addFilter = (key: RangeFilter, label: string, count: number) => {
			if (key !== "all" && count === 0 && state.filter !== key) return;
			const active = state.filter === key;
			const btn = filters.createEl("button", {
				cls: active ? "qb-pill qb-pill-active" : "qb-pill",
				text: `${label} ${count}`,
				attr: { type: "button", "aria-pressed": String(active) },
			});
			btn.addEventListener("click", () => {
				state.filter = key;
				this.draw();
			});
		};
		addFilter("all", "All", summary.total);
		if (block.edge > 0) {
			addFilter("low", "Low edge", summary.low);
			addFilter("high", "High edge", summary.high);
		}
		addFilter("unplaced", "Unplaced", summary.unplaced);

		if (summary.placed > 1 && state.filter !== "unplaced") {
			const sorts = toolbar.createDiv({ cls: "qb-pill-group qb-sort-group" });
			const addSort = (base: "file" | "pos" | "val" | "label", label: string) => {
				const isFile = base === "file";
				const asc = state.sort === (base === "pos" ? "pos-asc" : base === "val" ? "val-asc" : "label");
				const desc = state.sort === (base === "pos" ? "pos-desc" : base === "val" ? "val-desc" : "");
				const active = isFile ? state.sort === "file" : asc || desc;
				const arrow = !active || isFile ? "" : base === "label" ? " ↑" : asc ? " ↑" : " ↓";
				const btn = sorts.createEl("button", {
					cls: active ? "qb-pill qb-pill-sort qb-pill-active" : "qb-pill qb-pill-sort",
					text: `${label}${arrow}`,
					attr: { type: "button", "aria-pressed": String(active) },
				});
				btn.addEventListener("click", () => {
					if (isFile) state.sort = "file";
					else if (base === "pos") state.sort = state.sort === "pos-asc" ? "pos-desc" : "pos-asc";
					else if (base === "val") state.sort = state.sort === "val-desc" ? "val-asc" : "val-desc";
					else state.sort = state.sort === "label" ? "file" : "label";
					this.draw();
				});
			};
			addSort("file", "Default");
			addSort("pos", "Range");
			addSort("val", "Value");
			addSort("label", "A–Z");
		}

		const { bars, unplaced } = selectRanges(block.items, state.filter, state.sort, block.edge);
		const pct = (x: number) => `${(x * 100).toFixed(2)}%`;

		if (bars.length > 0) {
			const list = section.createDiv({ cls: "qb-ranges" });
			for (let i = 0; i < bars.length; i++) {
				const item = bars[i];
				const f = freshness(item, block, board.tz, now, forceFog);
				const rowKey = `${item.label}::${item.pos ?? "null"}::${item.note ?? ""}`;
				const hasDetail = Boolean(item.note);
				const isOpen = hasDetail && state.expanded.has(rowKey);

				const wrap = list.createDiv({ cls: isOpen ? "qb-range-wrap qb-range-wrap-open" : "qb-range-wrap" });
				const row = wrap.createDiv({
					cls: hasDetail ? "qb-range qb-range-clickable" : "qb-range",
					attr: hasDetail ? { title: item.note ?? "" } : {},
				});
				if (hasDetail) {
					row.addEventListener("click", () => {
						if (state.expanded.has(rowKey)) state.expanded.delete(rowKey);
						else state.expanded.add(rowKey);
						this.draw();
					});
				}

				const labelEl = row.createDiv({ cls: "qb-range-label", text: item.label });
				if (item.pos !== null && block.edge > 0 && !f.stale && (item.pos <= block.edge || item.pos >= 1 - block.edge)) {
					labelEl.addClass("qb-range-label-edge");
				}

				const bar = row.createDiv({ cls: "qb-range-bar" });
				bar.createDiv({ cls: "qb-range-track" });
				bar.createDiv({ cls: "qb-range-mid", attr: { style: "left: 50%" } });

				if (block.edge > 0) {
					const edgeCls = f.stale ? "qb-range-edge qb-range-edge-fog" : "qb-range-edge";
					bar.createDiv({ cls: `${edgeCls} qb-range-edge-left`, attr: { style: `left: 0; width: ${pct(block.edge)}` } });
					bar.createDiv({ cls: `${edgeCls} qb-range-edge-right`, attr: { style: `right: 0; width: ${pct(block.edge)}` } });
				}

				// Span fill connecting average cost mark to current position.
				if (item.mark !== undefined && item.pos !== null && Math.abs(item.pos - item.mark) > 0.002) {
					const left = Math.min(item.mark, item.pos);
					const width = Math.abs(item.pos - item.mark);
					const spanTone = f.stale ? "fog" : item.tone === "up" || item.tone === "down" ? item.tone : item.pos >= item.mark ? "up" : "down";
					bar.createDiv({
						cls: `qb-range-span qb-range-span-${spanTone}`,
						attr: { style: `left: ${pct(left)}; width: ${pct(width)}` },
					});
				}

				if (item.mark !== undefined) {
					bar.createDiv({
						cls: f.stale ? "qb-range-mark qb-range-mark-fog" : "qb-range-mark",
						attr: { style: `left: ${pct(item.mark)}`, title: `mark ${Math.round(item.mark * 100)}%` },
					});
				}
				if (item.pos !== null) {
					const isEdge = block.edge > 0 && (item.pos <= block.edge || item.pos >= 1 - block.edge);
					const dotCls = f.stale
						? "qb-range-dot qb-range-dot-fog"
						: `qb-range-dot${item.tone === "neutral" ? "" : ` qb-range-dot-${item.tone}`}${isEdge ? " qb-range-dot-edge" : ""}`;
					bar.createDiv({ cls: dotCls, attr: { style: `left: ${pct(item.pos)}` } });
				}

				row.createDiv({
					cls: figureClasses("qb-range-value", item.tone, f),
					text: item.value ?? "",
				});

				if (item.note) {
					row.createDiv({ cls: "qb-range-note-inline", text: item.note });
				} else {
					row.createDiv({ cls: "qb-range-note-inline qb-range-note-empty" });
				}

				// The block's chip already gives the age; a row repeats it only when it carries its own stamp, so the
				// bars get the width (Luca 2026-11-09: "maximize the amount of bar that I see").
				if (item.as_of !== undefined || item.stale_after !== undefined) chip(row, f);

				if (isOpen && item.note) {
					const detail = wrap.createDiv({ cls: "qb-range-detail" });
					const meta: string[] = [];
					if (item.pos !== null) meta.push(`range ${Math.round(item.pos * 100)}%`);
					if (item.mark !== undefined) meta.push(`mark ${Math.round(item.mark * 100)}%`);
					if (meta.length > 0) detail.createSpan({ cls: "qb-range-detail-meta", text: meta.join(" · ") });
					detail.createSpan({ cls: "qb-range-detail-text", text: item.note });
				}
			}
		} else if (state.filter !== "unplaced") {
			section.createDiv({ cls: "qb-muted qb-range-empty-filter", text: "No items match this filter." });
		}

		if (unplaced.length > 0) {
			const footer = section.createDiv({ cls: "qb-unplaced" });
			footer.createDiv({ cls: "qb-unplaced-head", text: `Unplaced (${unplaced.length})` });
			for (const item of unplaced) {
				this.drawUnplacedRow(footer, item, block, board, now, forceFog);
			}
		}
	}

	private drawUnplacedRow(
		parent: HTMLElement,
		item: RangeItem,
		block: RangeBlock,
		board: Board,
		now: number,
		forceFog: boolean,
	): void {
		const f = freshness(item, block, board.tz, now, forceFog);
		const row = parent.createDiv({ cls: "qb-unplaced-row" });
		row.createSpan({ cls: f.stale ? "qb-unplaced-dot qb-unplaced-dot-fog" : "qb-unplaced-dot" });
		row.createSpan({ cls: "qb-unplaced-label", text: item.label });
		if (item.note) row.createSpan({ cls: figureClasses("qb-unplaced-note", "warn", f), text: item.note });
		else row.createSpan({ cls: figureClasses("qb-unplaced-note", "warn", f), text: "no position" });
		if (item.as_of !== undefined || item.stale_after !== undefined) chip(row, f);
	}

	private drawSpark(section: HTMLElement, block: SparkBlock, f: Freshness, tz: string | undefined): void {
		const row = section.createDiv({ cls: "qb-spark" });
		const holder = row.createDiv({ cls: "qb-spark-line-holder" });
		const stats = sparkStats(block.points);
		const chartTone: Tone = f.stale ? "neutral" : stats?.tone ?? block.tone;
		drawSparkChart(holder, block.id, block.points, f.stale, chartTone, tz);

		const side = row.createDiv({ cls: "qb-spark-side" });
		const valueTone = block.delta ? "neutral" : block.tone;
		side.createDiv({ cls: figureClasses("qb-value qb-value-hero", valueTone, f), text: block.value });
		if (block.delta) side.createDiv({ cls: figureClasses("qb-delta-pill", block.tone, f), text: block.delta });
		if (stats && stats.count >= 2) {
			const span = stats.spanDays > 0 ? `${stats.spanDays} d` : `${stats.count} pts`;
			const pctTxt = stats.pct !== null ? ` (${formatSignedNum(stats.pct, 1)}%)` : "";
			const line = `${span}: ${formatSignedNum(stats.delta)}${pctTxt}`;
			side.createDiv({ cls: figureClasses("qb-spark-window", stats.tone, f), text: line });
		}
	}
}

function chip(parent: HTMLElement, f: Freshness): void {
	parent.createDiv({ cls: f.stale ? "qb-chip qb-chip-fog" : "qb-chip", text: chipText(f) });
}

function figureClasses(base: string, tone: Tone, f: Freshness): string {
	if (f.stale) return `${base} qb-fog`;
	return tone === "neutral" ? base : `${base} qb-tone-${tone}`;
}

const SPARK_W = 100;
const SPARK_H = 36;
const SPARK_PAD = 3;

function drawSparkChart(
	parent: HTMLElement,
	blockId: string,
	points: [number, number][],
	fogged: boolean,
	tone: Tone,
	tz: string | undefined,
): void {
	if (points.length === 0) {
		parent.createDiv({ cls: "qb-muted", text: "No points." });
		return;
	}
	const { t0, t1, v0, v1 } = sparkBounds(points);
	const firstVal = points[0][1];
	const xPct = (t: number) => (t1 === t0 ? 100 : ((t - t0) / (t1 - t0)) * 100);
	const yPct = (v: number) => {
		if (v1 === v0) return 50;
		const padPct = (SPARK_PAD / SPARK_H) * 100;
		return padPct + (1 - (v - v0) / (v1 - v0)) * (100 - 2 * padPct);
	};
	const xSvg = (t: number) => (xPct(t) / 100) * SPARK_W;
	const ySvg = (v: number) => (yPct(v) / 100) * SPARK_H;

	const frame = parent.createDiv({
		cls: `qb-spark-frame${fogged ? " qb-spark-frame-fog" : ` qb-spark-tone-${tone}`}`,
	});
	const canvas = frame.createDiv({ cls: "qb-spark-canvas" });

	// Build SVG line, area fill, and dashed start-baseline.
	const linePts =
		points.length === 1
			? `0,${ySvg(firstVal).toFixed(2)} ${SPARK_W},${ySvg(firstVal).toFixed(2)}`
			: points.map((p) => `${xSvg(p[0]).toFixed(2)},${ySvg(p[1]).toFixed(2)}`).join(" ");
	const areaPath =
		points.length === 1
			? `M 0,${ySvg(firstVal).toFixed(2)} L ${SPARK_W},${ySvg(firstVal).toFixed(2)} L ${SPARK_W},${SPARK_H} L 0,${SPARK_H} Z`
			: `M ${xSvg(points[0][0]).toFixed(2)},${SPARK_H} ` +
				points.map((p) => `L ${xSvg(p[0]).toFixed(2)},${ySvg(p[1]).toFixed(2)}`).join(" ") +
				` L ${xSvg(points[points.length - 1][0]).toFixed(2)},${SPARK_H} Z`;

	const gradId = `qb-grad-${blockId.toLowerCase().replace(/[^a-z0-9-]/g, "-")}`;
	const svg = canvas.createSvg("svg", {
		cls: "qb-sparkline",
		attr: { viewBox: `0 0 ${SPARK_W} ${SPARK_H}`, preserveAspectRatio: "none", role: "img" },
	});
	const defs = svg.createSvg("defs");
	const grad = defs.createSvg("linearGradient", { attr: { id: gradId, x1: "0", y1: "0", x2: "0", y2: "1" } });
	grad.createSvg("stop", { attr: { offset: "0%", "stop-color": "currentColor", "stop-opacity": fogged ? "0.08" : "0.22" } });
	grad.createSvg("stop", { attr: { offset: "100%", "stop-color": "currentColor", "stop-opacity": "0" } });

	const baseY = ySvg(firstVal).toFixed(2);
	svg.createSvg("line", {
		cls: "qb-spark-baseline",
		attr: { x1: "0", y1: baseY, x2: String(SPARK_W), y2: baseY, "vector-effect": "non-scaling-stroke" },
	});
	svg.createSvg("path", { cls: "qb-spark-area", attr: { d: areaPath, fill: `url(#${gradId})` } });
	svg.createSvg("polyline", {
		cls: "qb-spark-stroke",
		attr: { points: linePts, "vector-effect": "non-scaling-stroke" },
	});

	// Crisp HTML overlay: min/max tags, live endpoint dot, hover crosshair + tooltip.
	const axisTop = canvas.createDiv({ cls: "qb-spark-bound qb-spark-bound-max", text: formatNum(v1) });
	const axisBot = canvas.createDiv({ cls: "qb-spark-bound qb-spark-bound-min", text: formatNum(v0) });
	if (v0 === v1) axisBot.addClass("qb-hidden");
	void axisTop;

	const lastP = points[points.length - 1];
	canvas.createDiv({
		cls: "qb-spark-endpoint",
		attr: { style: `left: ${xPct(lastP[0]).toFixed(2)}%; top: ${yPct(lastP[1]).toFixed(2)}%` },
	});

	const guide = canvas.createDiv({ cls: "qb-spark-guide qb-hidden" });
	const hoverDot = canvas.createDiv({ cls: "qb-spark-hover-dot qb-hidden" });
	const tooltip = canvas.createDiv({ cls: "qb-spark-tooltip qb-hidden" });

	const hit = canvas.createDiv({ cls: "qb-spark-hit" });
	const showAt = (clientX: number) => {
		const rect = hit.getBoundingClientRect();
		const relX = clientX - rect.left;
		const idx = nearestPointIndex(points, relX, rect.width);
		const [ptT, ptV] = points[idx];
		const px = xPct(ptT);
		const py = yPct(ptV);
		guide.removeClass("qb-hidden");
		guide.setAttribute("style", `left: ${px.toFixed(2)}%`);
		hoverDot.removeClass("qb-hidden");
		hoverDot.setAttribute("style", `left: ${px.toFixed(2)}%; top: ${py.toFixed(2)}%`);

		tooltip.empty();
		tooltip.removeClass("qb-hidden");
		const flip = px > 62;
		tooltip.toggleClass("qb-spark-tooltip-flip", flip);
		tooltip.setAttribute("style", flip ? `right: ${(100 - px + 2).toFixed(2)}%` : `left: ${(px + 2).toFixed(2)}%`);
		tooltip.createDiv({ cls: "qb-spark-tt-val", text: formatNum(ptV) });
		const diff = ptV - firstVal;
		const diffPct = Math.abs(firstVal) > 1e-9 ? ` (${formatSignedNum((diff / Math.abs(firstVal)) * 100, 1)}%)` : "";
		tooltip.createDiv({
			cls: "qb-spark-tt-sub",
			text: idx === 0 ? `${formatShortDate(ptT, tz, true)} · start` : `${formatShortDate(ptT, tz, true)} · ${formatSignedNum(diff)}${diffPct}`,
		});
	};
	hit.addEventListener("pointermove", (ev: PointerEvent) => showAt(ev.clientX));
	hit.addEventListener("pointerleave", () => {
		guide.addClass("qb-hidden");
		hoverDot.addClass("qb-hidden");
		tooltip.addClass("qb-hidden");
	});

	// Date axis row underneath.
	const xAxis = frame.createDiv({ cls: "qb-spark-xaxis" });
	xAxis.createSpan({ text: formatShortDate(t0, tz) });
	if (t1 > t0) xAxis.createSpan({ text: formatShortDate(t1, tz) });
}
