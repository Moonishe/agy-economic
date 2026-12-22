/**
 * Smart text, log, JSON, HTML, Markdown, and diff distiller for Code Mode.
 *
 * Compression heuristics (structural line-numbered maps, heading breadcrumbs,
 * two-step drill-down, JSON schema & JSON-LD distillation, ANSI/progress stripping,
 * passing-test/build-chatter folding, zero-count guards, and error-prioritized log
 * compaction) are adapted for pure cross-platform Node.js from QwinkleTee/fastsh v1.4 (MIT).
 */

const ANSI_OSC_RX = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RX = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OTHER_RX = /\x1b[@-Z\\-_]/g;

const HARD_ERROR_STRICT_RX =
	/\b(?:err!|fatal|panic|panicked|panicking|exception|traceback|assertionerror|syntaxerror|typeerror|referenceerror|rangeerror|enoent|eacces|econnrefused|etimedout|segfault|unhandled|exit\s+code\s+[1-9]\d*|status[=:]\s*[45]\d\d|not ok\b|FAIL\b)\b|^\s*E\s{3,}|^npm ERR!|^error\[E\d+\]/i;
const WARNING_STRICT_RX = /\b(?:deprecationwarning|futurewarning|runtimewarning|userwarning)\b|\[WARN\]/i;
const STACK_CONT_RX = /^\s+(?:at\s+|File\s+"|-->\s+|Caused by:|\d+\s*\|\s*|\^+~*)/;
const BOILERPLATE_HEADING_RX =
	/^(?:trait implementations|auto trait implementations|blanket implementations|references|bibliography|footnotes|see also|external links|table of contents)\b/i;

function isIdentChar(ch) {
	if (!ch) return false;
	const c = ch.charCodeAt(0);
	return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95;
}

/**
 * Returns true if `keyword` occurs as an identifier-bounded token that is NOT part of a zero count
 * such as "0 errors", "0 failed", "Errors: 0", or "failed=0" (while preserving "10 failed").
 */
export function containsKeywordOutsideZeroCount(text, keyword, allowPluralS = false) {
	if (!text || !keyword) return false;
	const lower = text.toLowerCase();
	const kw = keyword.toLowerCase();
	let start = 0;
	while (start < lower.length) {
		const pos = lower.indexOf(kw, start);
		if (pos === -1) return false;
		let after = pos + kw.length;
		if (allowPluralS && lower[after] === "s") after++;
		const leftOk = pos === 0 || !isIdentChar(lower[pos - 1]);
		const rightOk = after >= lower.length || !isIdentChar(lower[after]);
		if (!leftOk || !rightOk) {
			start = pos + 1;
			continue;
		}

		// Ignore `<standalone '0'> <kw>` (e.g. "0 errors", "0 failed") while keeping "10 failed" and "1.0 errors".
		let p = pos;
		while (p > 0 && (lower[p - 1] === " " || lower[p - 1] === "\t")) p--;
		const precededByZero =
			p > 0 &&
			lower[p - 1] === "0" &&
			(p < 2 || (!isIdentChar(lower[p - 2]) && lower[p - 2] !== "."));

		// Ignore `<kw>[s][:|=] <standalone '0'>` (e.g. "Errors: 0", "failed=0") while keeping "Errors: 0.5".
		let q = after;
		let followedByZero = false;
		if (q < lower.length && (lower[q] === ":" || lower[q] === "=")) {
			q++;
			while (q < lower.length && (lower[q] === " " || lower[q] === "\t")) q++;
			if (
				lower[q] === "0" &&
				(q + 1 >= lower.length || (!isIdentChar(lower[q + 1]) && lower[q + 1] !== "."))
			) {
				followedByZero = true;
			}
		}

		if (!precededByZero && !followedByZero) return true;
		start = after;
	}
	return false;
}

function isHardErrorLine(trimmed) {
	if (!trimmed) return false;
	if (HARD_ERROR_STRICT_RX.test(trimmed)) return true;
	if (containsKeywordOutsideZeroCount(trimmed, "error", true)) return true;
	if (containsKeywordOutsideZeroCount(trimmed, "failed", false)) return true;
	if (containsKeywordOutsideZeroCount(trimmed, "failure", true)) return true;
	return false;
}

function isWarningLine(trimmed) {
	if (!trimmed) return false;
	if (WARNING_STRICT_RX.test(trimmed)) return true;
	if (containsKeywordOutsideZeroCount(trimmed, "warning", true)) return true;
	if (containsKeywordOutsideZeroCount(trimmed, "warn", false)) return true;
	return false;
}

function isBuildChatterLine(trimmed) {
	return (
		trimmed.startsWith("Compiling ") ||
		trimmed.startsWith("Downloading ") ||
		trimmed.startsWith("Downloaded ") ||
		trimmed.startsWith("Updating ") ||
		trimmed.startsWith("Blocking waiting for file lock") ||
		trimmed.startsWith("Locking ") ||
		trimmed.startsWith("Fresh ") ||
		trimmed.startsWith("Checking ") ||
		trimmed.startsWith("npm http fetch ") ||
		trimmed.startsWith("Resolving deltas:")
	);
}

function isPassingTestLine(trimmed) {
	return (
		(trimmed.startsWith("test ") && trimmed.endsWith("... ok")) ||
		trimmed.startsWith("PASS ") ||
		trimmed.startsWith("PASSED ") ||
		trimmed.endsWith(" PASSED") ||
		(trimmed.includes(" PASSED [") && trimmed.endsWith("%]")) ||
		trimmed.startsWith("--- PASS") ||
		(trimmed.startsWith("ok  ") && trimmed.includes("\t")) ||
		trimmed.startsWith("✓ ") ||
		trimmed.startsWith("✔ ") ||
		/^ok\s+\d+\s+-/.test(trimmed)
	);
}

/**
 * Classify a log line into error / warning / none plus whether it is foldable build/test chatter.
 */
export function classifyLogLine(line) {
	const trimmed = typeof line === "string" ? line.trim() : "";
	if (!trimmed) return { level: "none", isChatterOrPass: false };
	if (isHardErrorLine(trimmed)) return { level: "error", isChatterOrPass: false };
	if (isWarningLine(trimmed)) return { level: "warning", isChatterOrPass: false };
	if (isPassingTestLine(trimmed) || isBuildChatterLine(trimmed)) {
		return { level: "none", isChatterOrPass: true };
	}
	return { level: "none", isChatterOrPass: false };
}

const HTML_ENTITIES = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	copy: "©",
	reg: "®",
	trade: "™",
	laquo: "«",
	raquo: "»",
	bull: "•",
	middot: "·",
};

/**
 * Strip ANSI/OSC escapes, collapse carriage-return progress bars, and normalize newlines.
 */
export function stripAnsiAndProgress(input) {
	if (typeof input !== "string" || input.length === 0) return "";
	let text = input
		.replace(/\r\n/g, "\n")
		.replace(ANSI_OSC_RX, "")
		.replace(ANSI_CSI_RX, "")
		.replace(ANSI_OTHER_RX, "");

	if (text.includes("\r")) {
		text = text
			.split("\n")
			.map((line) => {
				if (!line.includes("\r")) return line;
				const parts = line.split("\r");
				for (let i = parts.length - 1; i >= 0; i--) {
					if (parts[i].length > 0) return parts[i];
				}
				return "";
			})
			.join("\n");
	}
	return text.replace(/\n{3,}/g, "\n\n");
}

/**
 * Safely slice a string without splitting UTF-16 surrogate pairs or leaving unclosed code fences.
 */
export function safeSlice(text, maxChars) {
	if (!text || text.length <= maxChars) return text || "";
	let end = Math.max(0, maxChars);
	if (end > 0 && end < text.length) {
		const code = text.charCodeAt(end - 1);
		if (code >= 0xd800 && code <= 0xdbff) {
			end -= 1;
		}
	}
	let sliced = text.slice(0, end);
	// Balance fenced code blocks if truncated inside one
	const fenceMatches = sliced.match(/^\s*```/gm);
	if (fenceMatches && fenceMatches.length % 2 === 1 && maxChars >= 8) {
		if (sliced.length + 4 <= maxChars) {
			sliced += "\n```";
		} else {
			let cut = Math.max(0, Math.min(sliced.length, maxChars - 4));
			if (cut > 0 && cut < sliced.length) {
				const code = sliced.charCodeAt(cut - 1);
				if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
			}
			const head = sliced.slice(0, cut);
			const headFences = head.match(/^\s*```/gm);
			if (headFences && headFences.length % 2 === 1) {
				sliced = `${head}\n\`\`\``;
			} else {
				sliced = head;
			}
		}
	}
	return sliced;
}

export function decodeHtmlEntities(str) {
	return str.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, body) => {
		if (body[0] === "#") {
			const codePoint =
				body[1] === "x" || body[1] === "X"
					? Number.parseInt(body.slice(2), 16)
					: Number.parseInt(body.slice(1), 10);
			if (Number.isFinite(codePoint) && codePoint > 0 && codePoint <= 0x10ffff) {
				try {
					return String.fromCodePoint(codePoint);
				} catch {
					return full;
				}
			}
			return full;
		}
		return HTML_ENTITIES[body.toLowerCase()] ?? full;
	});
}

function resolveSafeHref(href, baseUrl) {
	if (!href) return "";
	const trimmed = href.trim();
	if (!trimmed || /^(?:javascript|data|vbscript):/i.test(trimmed)) return "";
	if (trimmed.startsWith("#")) return trimmed;
	if (!baseUrl) return trimmed;
	try {
		const resolved = new URL(trimmed, baseUrl);
		if (resolved.protocol === "http:" || resolved.protocol === "https:") {
			return resolved.href;
		}
		return "";
	} catch {
		return "";
	}
}

function collapseSingleLine(str) {
	return decodeHtmlEntities(String(str || "").replace(/<[^>]+>/g, " "))
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Extract structured headline, articleBody, and description from `<script type="application/ld+json">`
 * blocks (bounded depth <= 64) and standard `<meta>` tags as fallback for thin/JS-rendered HTML.
 */
function extractStructuredHtmlMeta(html) {
	let headline = "";
	let articleBody = "";
	let description = "";

	const ldRx = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
	let match;
	let blocks = 0;
	while ((match = ldRx.exec(html)) !== null && blocks < 10) {
		blocks++;
		const raw = match[1]?.trim();
		if (!raw || raw.length > 256 * 1024) continue;
		let parsed;
		try {
			parsed = JSON.parse(raw);
		} catch {
			continue;
		}
		const stack = [{ val: parsed, depth: 0 }];
		let visited = 0;
		while (stack.length > 0 && visited < 2000) {
			const { val, depth } = stack.pop();
			visited++;
			if (!val || typeof val !== "object" || depth > 64) continue;
			if (Array.isArray(val)) {
				for (let i = val.length - 1; i >= 0; i--) {
					if (val[i] && typeof val[i] === "object") {
						stack.push({ val: val[i], depth: depth + 1 });
					}
				}
				continue;
			}
			if (!headline) {
				const h = typeof val.headline === "string" ? val.headline : typeof val.name === "string" ? val.name : "";
				const clean = collapseSingleLine(h);
				if (clean) headline = clean;
			}
			if (typeof val.articleBody === "string") {
				const clean = decodeHtmlEntities(val.articleBody).replace(/\r\n/g, "\n").trim();
				if (clean.length > articleBody.length) articleBody = clean;
			}
			if (!description && typeof val.description === "string") {
				const clean = collapseSingleLine(val.description);
				if (clean) description = clean;
			}
			for (const child of Object.values(val)) {
				if (child && typeof child === "object") {
					stack.push({ val: child, depth: depth + 1 });
				}
			}
		}
	}

	if (!headline) {
		const ogTitle =
			html.match(/<meta\b[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i) ||
			html.match(/<meta\b[^>]*content=["']([^"']+)["'][^>]*property=["']og:title["']/i);
		if (ogTitle) headline = collapseSingleLine(ogTitle[1]);
	}
	if (!description) {
		const metaDesc =
			html.match(/<meta\b[^>]*(?:name|property)=["'](?:description|og:description)["'][^>]*content=["']([^"']+)["']/i) ||
			html.match(/<meta\b[^>]*content=["']([^"']+)["'][^>]*(?:name|property)=["'](?:description|og:description)["']/i);
		if (metaDesc) description = collapseSingleLine(metaDesc[1]);
	}

	return { headline, articleBody, description };
}

/**
 * Convert HTML into compact, line-addressable Markdown while stripping scripts, styles,
 * navbars, footers, SVGs, and boilerplate chrome, with JSON-LD/meta fallback for JS-heavy pages.
 */
export function htmlToMarkdown(html, baseUrl = "") {
	if (typeof html !== "string" || !html.trim()) return { title: "", markdown: "" };

	const structured = extractStructuredHtmlMeta(html);
	const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
	const title = titleMatch ? collapseSingleLine(titleMatch[1]) : structured.headline;

	// Drop head and noisy non-content elements
	let body = html
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, "")
		.replace(/<(script|style|noscript|template|svg|iframe|canvas|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
		.replace(/<(nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

	// Prefer <main> or <article> if it holds substantial content (trims sidebar/cookie chrome)
	const fullTextLen = body.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().length;
	const mainMatch =
		body.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i) ||
		body.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
	if (mainMatch && fullTextLen > 400) {
		const mainTextLen = mainMatch[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().length;
		if (mainTextLen >= Math.max(250, fullTextLen * 0.3)) {
			body = mainMatch[1];
		}
	}

	// Preserve <pre> code blocks before stripping whitespace
	const codeBlocks = [];
	body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => {
		const langMatch = inner.match(/<code\b[^>]*class=["'][^"']*(?:language-|lang-)([a-zA-Z0-9_+-]+)/i);
		const lang = langMatch ? langMatch[1] : "";
		const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ""))
			.replace(/\r\n/g, "\n")
			.trim();
		const token = `\n@@CODEBLOCK_${codeBlocks.length}@@\n`;
		codeBlocks.push(`\`\`\`${lang}\n${clean}\n\`\`\``);
		return token;
	});

	// Inline code
	body = body.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => {
		const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
		return clean ? `\`${clean}\`` : "";
	});

	// Headings
	body = body.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level, inner) => {
		const clean = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
		if (!clean) return "\n";
		return `\n\n${"#".repeat(Number(level))} ${clean}\n\n`;
	});

	// Links
	body = body.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, inner) => {
		const label = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
		const url = resolveSafeHref(decodeHtmlEntities(href), baseUrl);
		if (!label) return "";
		if (!url || url === label || url.startsWith("#")) return label;
		return `[${label}](${url})`;
	});

	// Table rows -> compact pipe rows
	body = body.replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (_, row) => {
		const cells = [];
		row.replace(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi, (__, cell) => {
			const clean = decodeHtmlEntities(cell.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
			cells.push(clean.replace(/\|/g, "\\|"));
			return "";
		});
		return cells.length > 0 ? `\n| ${cells.join(" | ")} |` : "";
	});

	// Lists, blockquotes, horizontal rules, paragraphs, breaks
	body = body
		.replace(/<li\b[^>]*>/gi, "\n- ")
		.replace(/<\/li>/gi, "")
		.replace(/<blockquote\b[^>]*>/gi, "\n> ")
		.replace(/<\/blockquote>/gi, "\n")
		.replace(/<hr\b[^>]*\/?>/gi, "\n---\n")
		.replace(/<br\b[^>]*\/?>/gi, "\n")
		.replace(/<\/(?:p|div|section|header|article|main|tr|table|ul|ol|dl|dt|dd|figure|figcaption)>/gi, "\n\n")
		.replace(/<(?:p|div|section|header|table|ul|ol|dl|dt|dd)\b[^>]*>/gi, "\n");

	// Remove remaining tags & decode entities
	let text = decodeHtmlEntities(body.replace(/<[^>]+>/g, " "));

	// Clean horizontal whitespace per line
	text = text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((l) => l.replace(/[ \t]+/g, " ").trim())
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();

	// Restore fenced code blocks
	text = text.replace(/@@CODEBLOCK_(\d+)@@/g, (_, idx) => codeBlocks[Number(idx)] ?? "");

	// Fallback to JSON-LD / meta content when stripped HTML body is thin (typical for JS-rendered pages)
	if (text.length < 240 && (structured.articleBody || structured.description)) {
		const fallbackParts = [];
		const heading = structured.headline || title;
		if (heading) fallbackParts.push(`# ${heading}`);
		if (structured.description && (!structured.articleBody || !structured.articleBody.startsWith(structured.description.slice(0, 60)))) {
			fallbackParts.push(structured.description);
		}
		if (structured.articleBody) fallbackParts.push(structured.articleBody);
		if (text && !fallbackParts.some((p) => p.includes(text))) fallbackParts.push(text);
		const candidate = fallbackParts.join("\n\n").trim();
		if (candidate.length > text.length) {
			text = candidate;
		}
	}

	if (title && !text.startsWith(`# ${title}`)) {
		const firstLine = text.split("\n", 1)[0] || "";
		if (!firstLine.startsWith("# ")) {
			text = `# ${title}\n\n${text}`;
		}
	}

	return { title, markdown: text.trim() };
}

/**
 * Detect content type heuristically.
 */
export function detectKind(text, hint = "") {
	const h = String(hint || "").toLowerCase();
	if (h.includes("json")) return "json";
	if (h.includes("html") || h.includes("xhtml")) return "html";
	if (h.includes("markdown") || h === "md") return "markdown";
	if (h === "diff" || h === "patch") return "diff";
	if (h === "log") return "log";
	if (h === "text" || h === "plain") return "text";

	const trimmed = text.trimStart();
	if (
		(trimmed.startsWith("{") && text.trimEnd().endsWith("}")) ||
		(trimmed.startsWith("[") && text.trimEnd().endsWith("]"))
	) {
		try {
			JSON.parse(text);
			return "json";
		} catch {
			// Fall through
		}
	}
	if (/^(?:<!doctype\s+html|<html\b|<head\b|<body\b|<article\b|<main\b|<div\b)/i.test(trimmed)) {
		if (/<\/(?:html|body|div|p|section|article|main|head)>/i.test(text)) {
			return "html";
		}
	}
	if (/^(?:diff --git |--- a\/|\+\+\+ b\/|@@ -\d+)/m.test(text.slice(0, 2000))) {
		return "diff";
	}
	const lines = text.split("\n");
	let logLike = 0;
	if (lines.length >= 8) {
		logLike = lines
			.slice(0, 40)
			.filter(
				(l) =>
					/^\s*(?:\[?\d{4}-\d{2}-\d{2}|\d{2}:\d{2}:\d{2}|\[(?:INFO|WARN|ERROR|DEBUG|TRACE|PASS|FAIL|OK)\]|\b(?:INFO|WARN|ERROR|DEBUG|GET|POST|PUT|DELETE|PASS|FAIL)\b)/i.test(
						l,
					) ||
					classifyLogLine(l).level !== "none" ||
					classifyLogLine(l).isChatterOrPass,
			).length;
		if (logLike >= 3) return "log";
	}
	// Strong Markdown detection: ignore `#` inside fenced code blocks and reject code/log-like files.
	let inFence = false;
	let headingCount = 0;
	let hasSubHeading = false;
	let hasCodeFence = false;
	let hasMdStructure = false;
	let codeLikeLines = 0;
	for (const line of lines.slice(0, 400)) {
		if (/^\s*```/.test(line)) {
			inFence = !inFence;
			hasCodeFence = true;
			continue;
		}
		if (inFence) continue;
		const hm = /^(#{1,6})\s+\S/.exec(line);
		if (hm) {
			headingCount++;
			if (hm[1].length >= 2) hasSubHeading = true;
			continue;
		}
		if (/^\s*(?:[-*+]|\d+\.)\s+\S/.test(line) || /^\s*>\s+\S/.test(line) || /\[[^\]]+\]\([^)\s]+\)/.test(line) || /\*\*[^*]+\*\*/.test(line) || /^\s*\|.+\|\s*$/.test(line)) {
			hasMdStructure = true;
		}
		if (
			!/^(?: {4}|\t)/.test(line) &&
			/^\s*(?:def\s+\w+\s*\(|class\s+\w+[:({]|from\s+\S+\s+import\s+|import\s+[\w{]|export\s+(?:default\s+)?(?:function|const|class|let)|const\s+\w+\s*=|let\s+\w+\s*=|function\s+\w+\s*\(|pub\s+fn\s+|return\s+|#!\/)/.test(line)
		) {
			codeLikeLines++;
		}
	}
	if (headingCount >= 2 && codeLikeLines < 3 && (hasSubHeading || hasCodeFence || hasMdStructure)) {
		return "markdown";
	}
	return "text";
}

function normalizeLogTemplate(line) {
	return line
		.replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<TS>")
		.replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<TIME>")
		.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<UUID>")
		.replace(/\b0x[0-9a-f]+\b/gi, "<HEX>")
		.replace(/\b\d+(?:\.\d+)?(?:ms|s|us|µs|ns|KB|MB|GB|B|%)\b/g, "<QTY>")
		.replace(/\b\d{2,}\b/g, "<N>");
}

/**
 * Compact noisy logs/command output: strip ANSI/progress, fold passing test and build chatter,
 * collapse duplicate & repeated template lines, and prioritize hard error blocks (with context)
 * over warnings inside `maxChars`.
 */
export function compactLog(input, { maxChars = 4500 } = {}) {
	const cleaned = stripAnsiAndProgress(input);
	if (!cleaned) return "";
	const rawLines = cleaned.split("\n");
	if (cleaned.length <= maxChars && rawLines.length <= 20) return cleaned;

	// Pass 1: collapse consecutive exact duplicates
	const deduped = [];
	for (let i = 0; i < rawLines.length; ) {
		const cur = rawLines[i];
		let run = 1;
		while (i + run < rawLines.length && rawLines[i + run] === cur) {
			run++;
		}
		if (run >= 3 && cur.trim() !== "") {
			deduped.push(`${cur} [×${run}]`);
		} else {
			for (let k = 0; k < run; k++) deduped.push(cur);
		}
		i += run;
	}

	// Pass 1.5: fold multi-line passing test & build chatter runs (keeps failures & single lines intact)
	const dedupedClasses = deduped.map((line) => classifyLogLine(line));
	let totalChatter = 0;
	for (const cls of dedupedClasses) {
		if (cls.isChatterOrPass) totalChatter++;
	}

	const afterChatter = [];
	if (totalChatter >= 3) {
		for (let i = 0; i < deduped.length; ) {
			if (!dedupedClasses[i].isChatterOrPass) {
				afterChatter.push(deduped[i]);
				i++;
				continue;
			}
			let j = i;
			let count = 0;
			while (j < deduped.length) {
				if (dedupedClasses[j].isChatterOrPass) {
					count++;
					j++;
				} else if (deduped[j].trim() === "" && j + 1 < deduped.length && dedupedClasses[j + 1].isChatterOrPass) {
					j++;
				} else {
					break;
				}
			}
			if (count >= 2) {
				afterChatter.push(`  ... [×${count} passing test / build lines folded: ${deduped[i].trim().slice(0, 72)}]`);
			} else {
				afterChatter.push(deduped[i]);
			}
			i = j;
		}
	} else {
		afterChatter.push(...deduped);
	}

	// Pass 2: collapse high-frequency repetitive template lines (never collapsing hard errors + context)
	const classes = afterChatter.map((line) => classifyLogLine(line));
	const errorIndices = new Set();
	for (let i = 0; i < afterChatter.length; i++) {
		if (classes[i].level === "error") {
			errorIndices.add(i);
			for (let j = i + 1; j < Math.min(afterChatter.length, i + 5); j++) {
				if (STACK_CONT_RX.test(afterChatter[j])) errorIndices.add(j);
				else break;
			}
		}
	}

	const tplCounts = new Map();
	const tplKept = new Map();
	for (let i = 0; i < afterChatter.length; i++) {
		if (errorIndices.has(i) || afterChatter[i].trim() === "") continue;
		const tpl = normalizeLogTemplate(afterChatter[i]);
		tplCounts.set(tpl, (tplCounts.get(tpl) || 0) + 1);
	}

	const compacted = [];
	for (let i = 0; i < afterChatter.length; i++) {
		const line = afterChatter[i];
		if (errorIndices.has(i) || line.trim() === "") {
			compacted.push(line);
			continue;
		}
		const tpl = normalizeLogTemplate(line);
		const total = tplCounts.get(tpl) || 1;
		if (total >= 6) {
			const seen = (tplKept.get(tpl) || 0) + 1;
			tplKept.set(tpl, seen);
			if (seen <= 2) {
				compacted.push(line);
			} else if (seen === 3) {
				const omitted = total - 3;
				if (omitted > 0) {
					compacted.push(`  ... [×${omitted} similar lines omitted: ${line.slice(0, 80)}]`);
				}
			} else if (seen === total) {
				compacted.push(line);
			}
		} else {
			compacted.push(line);
		}
	}

	const joined = compacted.join("\n");
	if (joined.length <= maxChars) return joined;

	// Pass 3: structured head + prioritized hard error blocks (with pre/post context) + leftover warnings + tail
	const headBudget = Math.max(120, Math.floor(maxChars * 0.18));
	const diagBudget = Math.max(220, Math.floor(maxChars * 0.52));
	const tailBudget = Math.max(120, Math.floor(maxChars * 0.22));

	const headLines = [];
	let headLen = 0;
	for (const l of compacted) {
		if (headLen + l.length + 1 > headBudget) break;
		headLines.push(l);
		headLen += l.length + 1;
	}

	const tailLines = [];
	let tailLen = 0;
	for (let i = compacted.length - 1; i >= headLines.length; i--) {
		const l = compacted[i];
		if (tailLen + l.length + 1 > tailBudget) break;
		tailLines.unshift(l);
		tailLen += l.length + 1;
	}
	const tailStartIdx = compacted.length - tailLines.length;

	// Build merged hard-error diagnostic blocks (1 line pre-context + error + up to 5 continuation lines)
	const midClasses = compacted.map((l) => classifyLogLine(l));
	const rawErrRanges = [];
	const midWarnIndices = [];
	for (let i = headLines.length; i < tailStartIdx; i++) {
		if (midClasses[i].level === "error") {
			let start = i;
			if (
				i > headLines.length &&
				compacted[i - 1].trim() !== "" &&
				!isPassingTestLine(compacted[i - 1].trim()) &&
				midClasses[i - 1].level === "none"
			) {
				start = i - 1;
			}
			let end = i;
			for (let j = i + 1; j < Math.min(tailStartIdx, i + 6); j++) {
				if (STACK_CONT_RX.test(compacted[j])) end = j;
				else break;
			}
			if (rawErrRanges.length > 0 && start <= rawErrRanges[rawErrRanges.length - 1][1] + 1) {
				rawErrRanges[rawErrRanges.length - 1][1] = Math.max(rawErrRanges[rawErrRanges.length - 1][1], end);
			} else {
				rawErrRanges.push([start, end]);
			}
			i = end;
		} else if (midClasses[i].level === "warning") {
			midWarnIndices.push(i);
		}
	}

	const midErrors = [];
	const seenErr = new Set();
	let diagLen = 0;
	let totalMidErrorBlocks = rawErrRanges.length;
	let shownErrorBlocks = 0;
	for (const [s, e] of rawErrRanges) {
		const blockLines = [];
		for (let k = s; k <= e; k++) {
			const trimmed = compacted[k].trim();
			if (trimmed && midClasses[k].level === "error" && seenErr.has(trimmed)) continue;
			if (trimmed && midClasses[k].level === "error") seenErr.add(trimmed);
			blockLines.push(`L${k + 1}: ${compacted[k]}`);
		}
		if (blockLines.length === 0) continue;
		const blockStr = blockLines.join("\n");
		if (diagLen + blockStr.length + 2 > diagBudget && midErrors.length > 0) break;
		midErrors.push(blockStr);
		diagLen += blockStr.length + 2;
		shownErrorBlocks++;
	}

	// Only allocate leftover diagnostic budget to warnings after all hard errors have been placed
	const midWarnings = [];
	const seenWarn = new Set();
	const remainingWarnBudget = diagBudget - diagLen - 40;
	let warnLen = 0;
	if (shownErrorBlocks === totalMidErrorBlocks && remainingWarnBudget >= 100 && midWarnIndices.length > 0) {
		for (const idx of midWarnIndices) {
			const line = compacted[idx];
			const key = line.trim();
			if (!key || seenWarn.has(key)) continue;
			seenWarn.add(key);
			const formatted = `L${idx + 1}: ${line}`;
			if (warnLen + formatted.length + 1 > remainingWarnBudget) break;
			midWarnings.push(formatted);
			warnLen += formatted.length + 1;
		}
	}

	const parts = [];
	if (headLines.length > 0) parts.push(headLines.join("\n"));
	if (midErrors.length > 0) {
		parts.push(
			`--- errors/diagnostics (${shownErrorBlocks}/${totalMidErrorBlocks} blocks shown) ---\n${midErrors.join("\n")}`,
		);
	}
	if (midWarnings.length > 0) {
		parts.push(
			`--- warnings (${midWarnings.length}/${midWarnIndices.length} shown) ---\n${midWarnings.join("\n")}`,
		);
	}
	if (midErrors.length === 0 && midWarnings.length === 0) {
		const omittedLines = Math.max(0, tailStartIdx - headLines.length);
		parts.push(`... [${omittedLines} middle lines omitted] ...`);
	}
	if (tailLines.length > 0) parts.push(`--- tail ---\n${tailLines.join("\n")}`);

	return safeSlice(parts.join("\n"), maxChars);
}

function inferTypeLabel(val) {
	if (val === null) return "null";
	if (Array.isArray(val)) return `array(${val.length})`;
	const t = typeof val;
	if (t === "string") return val.length > 40 ? `string(${val.length})` : "string";
	if (t === "object") return `object(${Object.keys(val).length} keys)`;
	return t;
}

function shrinkJsonValue(val, depth = 0, maxStr = 100, opts = {}) {
	const maxDepth = opts.maxDepth ?? 2;
	const maxKeys = depth === 0 ? (opts.maxKeys ?? 16) : (opts.maxNestedKeys ?? Math.max(8, Math.floor((opts.maxKeys ?? 16) * 0.75)));
	const maxItems = opts.maxItems ?? 3;
	if (val === null || typeof val !== "object") {
		if (typeof val === "string" && val.length > maxStr) {
			return `${val.slice(0, maxStr)}…(${val.length}ch)`;
		}
		return val;
	}
	if (depth >= maxDepth) return `<${inferTypeLabel(val)}>`;
	if (Array.isArray(val)) {
		if (val.length === 0) return [];
		if (val.length <= maxItems) return val.map((x) => shrinkJsonValue(x, depth + 1, maxStr, opts));
		const headCount = Math.max(2, maxItems - 1);
		const sliced = val.slice(0, headCount).map((x) => shrinkJsonValue(x, depth + 1, maxStr, opts));
		sliced.push(`…(+${val.length - headCount - 1} more)…`);
		sliced.push(shrinkJsonValue(val[val.length - 1], depth + 1, maxStr, opts));
		return sliced;
	}
	const keys = Object.keys(val);
	const out = {};
	for (const k of keys.slice(0, maxKeys)) {
		out[k] = shrinkJsonValue(val[k], depth + 1, maxStr, opts);
	}
	if (keys.length > maxKeys) {
		out[`…+${keys.length - maxKeys} keys`] = keys.slice(maxKeys, maxKeys + 8).join(", ");
	}
	return out;
}

function budgetJsonPreview(parsed, maxChars) {
	const isArr = Array.isArray(parsed);
	const header = isArr
		? `JSON Array (${parsed.length} items, budgeted to ${maxChars} chars):\n`
		: `JSON Object (${Object.keys(parsed).length} keys, budgeted to ${maxChars} chars):\n`;
	const avail = maxChars - header.length;
	if (avail < 40) return null;
	const tiers = [
		{ maxDepth: 6, maxKeys: 60, maxNestedKeys: 40, maxItems: 30, maxStr: 1200 },
		{ maxDepth: 5, maxKeys: 45, maxNestedKeys: 30, maxItems: 20, maxStr: 600 },
		{ maxDepth: 4, maxKeys: 32, maxNestedKeys: 20, maxItems: 12, maxStr: 320 },
		{ maxDepth: 3, maxKeys: 24, maxNestedKeys: 16, maxItems: 8, maxStr: 180 },
	];
	for (const tier of tiers) {
		const shrunk = shrinkJsonValue(parsed, 0, tier.maxStr, tier);
		const pretty = JSON.stringify(shrunk, null, 2);
		if (pretty.length <= avail) return `${header}${pretty}`;
		const compact = JSON.stringify(shrunk);
		if (compact.length <= avail) return `${header}${compact}`;
	}
	return null;
}

/**
 * Distill large JSON into compact schema + counts + sample items (great for GitHub/REST APIs).
 */
export function digestJson(raw, { maxChars = 4500, query, find, lines } = {}) {
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return compactLog(raw, { maxChars });
	}

	// If explicit drill-down requested on JSON, pretty-print and run document drill-down
	if (query || find || lines) {
		const pretty = JSON.stringify(parsed, null, 2);
		return digestDocument(pretty, { maxChars, query, find, lines });
	}

	const compactStr = JSON.stringify(parsed);
	if (compactStr.length <= maxChars) return compactStr;

	// For moderate payloads (<= 60 KB), use the available maxChars budget proportionally to keep real content.
	if (parsed && typeof parsed === "object" && compactStr.length <= 60_000) {
		const budgeted = budgetJsonPreview(parsed, maxChars);
		if (budgeted) return budgeted;
		const suffix = `\n... [truncated JSON; ${compactStr.length} chars total]`;
		const pretty = JSON.stringify(parsed, null, 2);
		if (suffix.length >= maxChars) return safeSlice(pretty, maxChars);
		return `${safeSlice(pretty, maxChars - suffix.length)}${suffix}`;
	}

	const out = [];
	if (Array.isArray(parsed)) {
		out.push(`JSON Array: ${parsed.length} items (${raw.length} chars)`);
		const firstObj = parsed.find((x) => x && typeof x === "object" && !Array.isArray(x));
		if (firstObj) {
			const keys = Object.keys(firstObj);
			const schema = keys
				.slice(0, 20)
				.map((k) => `${k}:${inferTypeLabel(firstObj[k])}`)
				.join(", ");
			out.push(`Item schema (${keys.length} keys): { ${schema}${keys.length > 20 ? ", …" : ""} }`);
		}
		// Compact indexed entries if objects have recognizable title/name/id fields
		const labelKeys = ["full_name", "name", "title", "tag_name", "path", "id", "sha", "login", "message", "url"];
		if (firstObj && labelKeys.some((k) => k in firstObj)) {
			const maxList = Math.min(parsed.length, 25);
			const rows = [];
			for (let i = 0; i < maxList; i++) {
				const it = parsed[i];
				if (!it || typeof it !== "object") {
					rows.push(`[${i}] ${JSON.stringify(it).slice(0, 80)}`);
					continue;
				}
				const picked = [];
				for (const k of labelKeys) {
					if (it[k] !== undefined && it[k] !== null && it[k] !== "") {
						const v = String(it[k]).replace(/\s+/g, " ").slice(0, 70);
						picked.push(`${k}=${v}`);
						if (picked.length >= 3) break;
					}
				}
				rows.push(`[${i}] ${picked.join(" | ") || JSON.stringify(shrinkJsonValue(it, 1, 50))}`);
			}
			out.push(`Entries (showing ${maxList}/${parsed.length}):\n${rows.join("\n")}`);
		}
		const samples =
			parsed.length <= 3
				? parsed.map((x) => shrinkJsonValue(x, 0, 90))
				: [
						shrinkJsonValue(parsed[0], 0, 90),
						shrinkJsonValue(parsed[1], 0, 90),
						shrinkJsonValue(parsed[parsed.length - 1], 0, 90),
					];
		out.push(`Samples (first 2 + last):\n${JSON.stringify(samples, null, 2)}`);
	} else if (parsed && typeof parsed === "object") {
		const keys = Object.keys(parsed);
		out.push(`JSON Object: ${keys.length} top-level keys (${raw.length} chars)`);
		const schemaLines = keys.slice(0, 30).map((k) => {
			const v = parsed[k];
			if (Array.isArray(v)) {
				const sub = v[0] && typeof v[0] === "object" && !Array.isArray(v[0])
					? ` [{${Object.keys(v[0]).slice(0, 6).join(",")}}]`
					: "";
				return `  ${k}: array(${v.length})${sub}`;
			}
			if (v && typeof v === "object") {
				return `  ${k}: object(${Object.keys(v).length} keys: ${Object.keys(v).slice(0, 6).join(",")})`;
			}
			const preview = typeof v === "string" ? JSON.stringify(v.slice(0, 80)) : String(v);
			return `  ${k}: ${preview}`;
		});
		out.push(schemaLines.join("\n"));
		if (keys.length > 30) out.push(`  … +${keys.length - 30} more keys`);

		// Highlight largest array field if present (common REST envelope like { items: [...] })
		const bigArrKey = keys.find((k) => Array.isArray(parsed[k]) && parsed[k].length > 0);
		if (bigArrKey) {
			const arr = parsed[bigArrKey];
			const samples = arr.slice(0, 2).map((x) => shrinkJsonValue(x, 0, 80));
			out.push(`Sample ${bigArrKey}[0..${samples.length - 1}] (of ${arr.length}):\n${JSON.stringify(samples, null, 2)}`);
		}
	} else {
		return safeSlice(String(parsed), maxChars);
	}

	return safeSlice(out.join("\n"), maxChars);
}

/**
 * Distill unified diffs by file summary (+added/-deleted) + hunks within maxChars.
 */
export function digestDiff(raw, { maxChars = 4500 } = {}) {
	const cleaned = stripAnsiAndProgress(raw);
	if (cleaned.length <= maxChars) return cleaned;
	const lines = cleaned.split("\n");
	const files = [];
	let cur = null;
	let sawGitHeader = false;
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i];
		const gitM = l.match(/^diff --git a\/(.+?) b\/(.+)$/);
		if (gitM) {
			sawGitHeader = true;
			cur = { name: gitM[2] || gitM[1], added: 0, deleted: 0, startLine: i + 1 };
			files.push(cur);
			continue;
		}
		if (l.startsWith("--- ") && !sawGitHeader && cur) {
			cur = null;
			continue;
		}
		const plusM = l.match(/^\+\+\+ (?:b\/)?(.+)$/);
		if (plusM && (!cur || !sawGitHeader)) {
			cur = { name: plusM[1], added: 0, deleted: 0, startLine: i + 1 };
			files.push(cur);
			continue;
		}
		if (cur) {
			if (l.startsWith("+") && !l.startsWith("+++")) cur.added++;
			else if (l.startsWith("-") && !l.startsWith("---")) cur.deleted++;
		}
	}
	const summary = [
		`Diff summary (${files.length} files, ${lines.length} lines):`,
		...files.slice(0, 40).map((f) => `  L${f.startLine}: ${f.name} (+${f.added}/-${f.deleted})`),
	];
	if (files.length > 40) summary.push(`  … +${files.length - 40} more files`);
	const header = summary.join("\n");
	const remaining = maxChars - header.length - 20;
	if (remaining <= 200) return safeSlice(header, maxChars);
	return `${header}\n\n${safeSlice(cleaned, remaining)}`;
}

function parseLineRange(spec, totalLines) {
	if (!spec) return null;
	let start = 1;
	let end = totalLines;
	if (Array.isArray(spec)) {
		start = Number(spec[0]) || 1;
		end = Number(spec[1]) || totalLines;
	} else if (typeof spec === "object") {
		start = Number(spec.start ?? spec.startLine ?? 1) || 1;
		end = Number(spec.end ?? spec.endLine ?? totalLines) || totalLines;
	} else {
		const m = String(spec)
			.trim()
			.match(/^L?(\d+)(?:\s*[-:,]\s*L?(\d+))?$/i);
		if (!m) return null;
		start = Number(m[1]);
		end = m[2] ? Number(m[2]) : Math.min(totalLines, start + 80);
	}
	start = Math.max(1, Math.min(totalLines, start));
	end = Math.max(start, Math.min(totalLines, end));
	return [start, end];
}

function isBoilerplateHeading(text) {
	return BOILERPLATE_HEADING_RX.test(String(text || "").trim());
}

function extractHeadings(lines) {
	const headings = [];
	const stack = [];
	let inFence = false;
	for (let i = 0; i < lines.length; i++) {
		const l = lines[i];
		if (/^\s*```/.test(l)) {
			inFence = !inFence;
			continue;
		}
		if (inFence) continue;
		const m = l.match(/^(#{1,6})\s+(.+)$/);
		if (m) {
			const level = m[1].length;
			const text = m[2].trim();
			while (stack.length > 0 && stack[stack.length - 1].level >= level) {
				stack.pop();
			}
			stack.push({ level, text });
			let breadcrumb = stack.map((s) => s.text).join(" > ");
			if (breadcrumb.length > 100) breadcrumb = `${breadcrumb.slice(0, 97)}...`;
			headings.push({
				line: i + 1,
				level,
				text,
				breadcrumb,
				boilerplate: isBoilerplateHeading(text),
			});
		}
	}
	return headings;
}

function findBreadcrumbForLine(headings, line1Based) {
	if (!headings || headings.length === 0) return "";
	let lo = 0;
	let hi = headings.length - 1;
	let best = -1;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (headings[mid].line <= line1Based) {
			best = mid;
			lo = mid + 1;
		} else {
			hi = mid - 1;
		}
	}
	return best >= 0 ? headings[best].breadcrumb : "";
}

function splitQueryTerms(query) {
	const raw = String(query || "");
	const expanded = raw
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/_/g, " ");
	const tokens = `${raw} ${expanded}`
		.toLowerCase()
		.split(/[^a-z0-9_\u0400-\u04ff]+/i)
		.filter((t) => t.length >= 2);
	return Array.from(new Set(tokens));
}

/**
 * Distill Markdown / plain document into either:
 * - exact line slice (`lines`)
 * - matched heading section (`section`)
 * - regex/literal line search (`find`)
 * - keyword-scored top passages (`query`)
 * - or a line-numbered structural map (`L1..LN`) under `maxChars`.
 */
export function digestDocument(text, { maxChars = 4500, query, section, find, lines: lineSpec, includeDrillHint = true } = {}) {
	const cleaned = stripAnsiAndProgress(text);
	const allLines = cleaned.split("\n");
	const totalLines = allLines.length;

	// 1. Exact line range drill-down
	if (lineSpec) {
		const range = parseLineRange(lineSpec, totalLines);
		if (range) {
			const [s, e] = range;
			const numbered = allLines.slice(s - 1, e).map((l, idx) => `L${s + idx}: ${l}`);
			return safeSlice(`Lines L${s}-L${e} of ${totalLines}:\n${numbered.join("\n")}`, maxChars);
		}
	}

	// 2. Section drill-down by heading
	if (section) {
		const needle = String(section).trim().toLowerCase();
		const headings = extractHeadings(allLines);
		const idx = headings.findIndex((h) => h.text.toLowerCase().includes(needle));
		if (idx !== -1) {
			const startH = headings[idx];
			let endLine = totalLines;
			for (let k = idx + 1; k < headings.length; k++) {
				if (headings[k].level <= startH.level) {
					endLine = headings[k].line - 1;
					break;
				}
			}
			const slice = allLines
				.slice(startH.line - 1, endLine)
				.map((l, off) => `L${startH.line + off}: ${l}`);
			return safeSlice(
				`Section "${startH.text}" (L${startH.line}-L${endLine} of ${totalLines}):\n${slice.join("\n")}`,
				maxChars,
			);
		}
		const avail = headings
			.slice(0, 25)
			.map((h) => `L${h.line}: ${"#".repeat(h.level)} ${h.text}`)
			.join("\n");
		return safeSlice(
			`Section "${section}" not found. Available headings (${headings.length}):\n${avail || "(none)"}`,
			maxChars,
		);
	}

	// 3. Literal / regex find drill-down with +-2 context lines
	if (find) {
		const pattern = String(find);
		let rx;
		try {
			rx = new RegExp(pattern, "i");
		} catch {
			rx = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
		}
		const hitIndices = [];
		for (let i = 0; i < totalLines; i++) {
			if (rx.test(allLines[i])) hitIndices.push(i);
		}
		if (hitIndices.length === 0) {
			return `No matches for "${pattern}" across ${totalLines} lines.`;
		}
		// Merge +-2 context windows
		const ranges = [];
		for (const idx of hitIndices) {
			const s = Math.max(0, idx - 2);
			const e = Math.min(totalLines - 1, idx + 2);
			if (ranges.length > 0 && s <= ranges[ranges.length - 1][1] + 1) {
				ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], e);
			} else {
				ranges.push([s, e]);
			}
		}
		const headings = extractHeadings(allLines);
		const out = [`Matches for "${pattern}": ${hitIndices.length} line(s) across ${ranges.length} block(s)`];
		let len = out[0].length;
		for (const [s, e] of ranges) {
			let firstHit = s;
			for (let k = s; k <= e; k++) {
				if (rx.test(allLines[k])) {
					firstHit = k;
					break;
				}
			}
			const bc = findBreadcrumbForLine(headings, firstHit + 1);
			const block = [bc ? `-- L${s + 1}-L${e + 1} (${bc}) --` : `-- L${s + 1}-L${e + 1} --`];
			for (let k = s; k <= e; k++) {
				const mark = rx.test(allLines[k]) ? ">" : " ";
				block.push(`${mark}L${k + 1}: ${allLines[k]}`);
			}
			const str = block.join("\n");
			if (len + str.length + 2 > maxChars && out.length > 1) {
				out.push(`... [additional matches omitted under ${maxChars}-char budget]`);
				break;
			}
			out.push(str);
			len += str.length + 2;
		}
		return safeSlice(out.join("\n"), maxChars);
	}

	// 4. Semantic-ish BM25 / token-overlap passage query with identifier splitting & breadcrumbs
	if (query) {
		const terms = splitQueryTerms(query);
		if (terms.length === 0) return digestDocument(cleaned, { maxChars });
		const headings = extractHeadings(allLines);

		// Group into section-aware <=12-line chunks (breaking cleanly before Markdown headings outside fences)
		const chunks = [];
		let curStart = 0;
		let curLines = [];
		let inFence = false;
		const flushChunk = (endIdx) => {
			const txt = curLines.join("\n").trim();
			if (txt) {
				chunks.push({ start: curStart + 1, end: endIdx + 1, text: txt, lower: txt.toLowerCase() });
			}
			curLines = [];
		};
		for (let i = 0; i < totalLines; i++) {
			const line = allLines[i];
			const isFence = /^\s*```/.test(line);
			const isHeading = !inFence && !isFence && /^#{1,6}\s+\S/.test(line);
			if (isHeading && curLines.length > 0) {
				flushChunk(i - 1);
				curStart = i;
			}
			if (curLines.length === 0) curStart = i;
			curLines.push(line);
			if (isFence) inFence = !inFence;
			const isBreak = !inFence && line.trim() === "" && curLines.length >= 4;
			if (isBreak || curLines.length >= 12 || i === totalLines - 1) {
				flushChunk(i);
				curStart = i + 1;
			}
		}

		// Score chunks by unique term coverage + IDF-weighted frequency + heading boost
		const df = new Map();
		for (const t of terms) {
			let c = 0;
			for (const ch of chunks) if (ch.lower.includes(t)) c++;
			df.set(t, c);
		}
		const N = Math.max(1, chunks.length);
		const scored = chunks
			.map((ch) => {
				let score = 0;
				let matchedTerms = 0;
				for (const t of terms) {
					if (!ch.lower.includes(t)) continue;
					matchedTerms++;
					const idf = Math.log(1 + (N + 0.5) / ((df.get(t) || 0) + 0.5));
					let hits = 0;
					let pos = 0;
					while ((pos = ch.lower.indexOf(t, pos)) !== -1 && hits < 5) {
						hits++;
						pos += t.length;
					}
					score += idf * (1 + Math.log1p(hits));
				}
				if (matchedTerms === 0) return { ...ch, score: 0 };
				if (/^#{1,6}\s/m.test(ch.text)) score *= 1.25;
				score *= 1 + (matchedTerms / terms.length);
				return { ...ch, score };
			})
			.filter((ch) => ch.score > 0)
			.sort((a, b) => b.score - a.score);

		if (scored.length === 0) {
			return `No relevant passages for query "${query}" across ${totalLines} lines.`;
		}

		const picked = [];
		let used = 80;
		for (const ch of scored) {
			const bc = findBreadcrumbForLine(headings, ch.start);
			const hdr = bc ? `--- L${ch.start}-L${ch.end} (${bc}) ---` : `--- L${ch.start}-L${ch.end} ---`;
			const formatted = `${hdr}\n${ch.text}`;
			if (used + formatted.length + 2 > maxChars && picked.length > 0) break;
			picked.push({ start: ch.start, formatted });
			used += formatted.length + 2;
		}
		picked.sort((a, b) => a.start - b.start);
		return safeSlice(
			`Query "${query}" (${picked.length}/${scored.length} matched chunks, ${totalLines} total lines):\n\n${picked.map((p) => p.formatted).join("\n\n")}`,
			maxChars,
		);
	}

	// 5. Already fits within budget
	if (cleaned.length <= maxChars) return cleaned;

	// 6. Default: Compact line-numbered structural map (L1..LN) + intro + key outlines
	const headings = extractHeadings(allLines);
	const out = [];

	// Intro excerpt (~18% budget)
	const introBudget = Math.max(180, Math.floor(maxChars * 0.18));
	const introLines = [];
	let introLen = 0;
	for (let i = 0; i < Math.min(totalLines, 25); i++) {
		const l = allLines[i];
		if (introLen + l.length + 6 > introBudget) break;
		introLines.push(`L${i + 1}: ${l}`);
		introLen += l.length + 6;
	}
	if (introLines.length > 0) {
		out.push(`## Overview (L1-L${introLines.length} of L${totalLines})\n${introLines.join("\n")}`);
	}

	// Heading map (~65% budget); demote boilerplate headings (e.g. Trait Implementations / References)
	if (headings.length > 0) {
		const mapBudget = Math.max(400, Math.floor(maxChars * 0.65));
		const nonBoilerplate = headings.filter((h) => !h.boilerplate);
		const displayHeadings = nonBoilerplate.length >= 2 ? nonBoilerplate : headings;
		const skippedBoilerplate = headings.length - displayHeadings.length;
		const includePreviews = displayHeadings.length <= 10 && displayHeadings.length * 105 <= mapBudget;
		const mapLines = [];
		let mapLen = 0;
		for (let i = 0; i < displayHeadings.length; i++) {
			const h = displayHeadings[i];
			const origIdx = headings.indexOf(h);
			const nextLine = headings[origIdx + 1] ? headings[origIdx + 1].line - 1 : totalLines;
			const span = nextLine - h.line + 1;
			let preview = "";
			if (includePreviews) {
				for (let k = h.line; k < Math.min(nextLine, h.line + 4); k++) {
					const candidate = allLines[k]?.trim() || "";
					if (candidate && !candidate.startsWith("#") && !candidate.startsWith("```")) {
						preview = ` — ${candidate.slice(0, 70)}`;
						break;
					}
				}
			}
			const indent = h.level > 2 ? "  ".repeat(Math.min(3, h.level - 2)) : "";
			const entry = `L${h.line} (${span}L): ${indent}${"#".repeat(h.level)} ${h.text}${preview}`;
			if (mapLen + entry.length + 1 > mapBudget) {
				mapLines.push(`... (+${displayHeadings.length - i} more headings)`);
				break;
			}
			mapLines.push(entry);
			mapLen += entry.length + 1;
		}
		if (skippedBoilerplate > 0) {
			mapLines.push(`... (+${skippedBoilerplate} boilerplate section(s) omitted; still searchable via section/query)`);
		}
		out.push(`## Structural Map (${headings.length} sections, L1-L${totalLines})\n${mapLines.join("\n")}`);
	} else {
		// No headings: keep head + tail excerpt
		const tailBudget = Math.max(200, Math.floor(maxChars * 0.35));
		const tail = [];
		let tLen = 0;
		for (let i = totalLines - 1; i >= introLines.length; i--) {
			const entry = `L${i + 1}: ${allLines[i]}`;
			if (tLen + entry.length + 1 > tailBudget) break;
			tail.unshift(entry);
			tLen += entry.length + 1;
		}
		if (tail.length > 0) {
			out.push(`## Tail (L${totalLines - tail.length + 1}-L${totalLines})\n${tail.join("\n")}`);
		}
	}

	if (includeDrillHint) {
		out.push(`Drill down: pass { section: "...", query: "...", find: "...", or lines: "A-B" }`);
	}
	return safeSlice(out.join("\n\n"), maxChars);
}

/**
 * Unified smart distiller for arbitrary text, JSON, HTML, Markdown, diffs, or logs.
 */
export function smartDigest(input, opts = {}) {
	const raw = typeof input === "string" ? input : JSON.stringify(input ?? "");
	const maxChars = Math.max(200, Math.min(24_000, Number(opts.maxChars) || 4500));
	const kind = detectKind(raw, opts.kind || opts.contentType || "");
	const drill = {
		maxChars,
		query: opts.query,
		section: opts.section,
		find: opts.find,
		lines: opts.lines,
		includeDrillHint: opts.includeDrillHint ?? true,
	};

	let text;
	let title = opts.title || "";
	let canonicalLines = 0;

	if (kind === "html") {
		const conv = htmlToMarkdown(raw, opts.baseUrl || "");
		title = title || conv.title;
		canonicalLines = conv.markdown ? conv.markdown.split("\n").length : 0;
		text = digestDocument(conv.markdown, drill);
	} else if (kind === "json") {
		canonicalLines = raw.split("\n").length;
		text = digestJson(raw, drill);
	} else if (kind === "diff" && !opts.query && !opts.find && !opts.lines) {
		canonicalLines = raw.split("\n").length;
		text = digestDiff(raw, { maxChars });
	} else if (kind === "markdown" || opts.query || opts.section || opts.find || opts.lines) {
		const cleaned = stripAnsiAndProgress(raw);
		canonicalLines = cleaned.split("\n").length;
		text = digestDocument(cleaned, drill);
	} else {
		const cleaned = stripAnsiAndProgress(raw);
		canonicalLines = cleaned.split("\n").length;
		text = compactLog(cleaned, { maxChars });
	}

	const rawChars = raw.length;
	const outChars = text.length;
	const ratio = outChars > 0 ? Number((rawChars / outChars).toFixed(1)) : 1;

	return {
		text,
		title,
		kind,
		rawChars,
		outChars,
		compressed: outChars < rawChars,
		ratio,
		totalLines: canonicalLines,
	};
}

/**
 * Smart overflow handler for Code Mode execute() responses.
 * Uses structural distillation for compressible multi-line/JSON/HTML/log payloads while
 * preserving the standard `truncated N chars; full output saved to <path>` contract.
 */
export function formatSmartOverflow(fullText, maxChars, savedPath = "") {
	if (fullText.length <= maxChars) return fullText;

	const kind = detectKind(fullText);
	const lineCount = fullText.split("\n").length;
	const isCompressible = kind === "json" || kind === "html" || kind === "markdown" || kind === "diff" || lineCount >= 6;

	if (isCompressible) {
		const reserve = savedPath ? Math.min(220, savedPath.length + 120) : 90;
		const digestBudget = Math.max(120, maxChars - reserve);
		const res = smartDigest(fullText, { maxChars: digestBudget, kind, includeDrillHint: false });
		const omitted = Math.max(0, fullText.length - res.text.length);
		const ratioNote = res.ratio > 1.1 ? `${res.kind}, ${res.ratio}x` : res.kind;
		const note = savedPath
			? `\n... [smart-distilled (${ratioNote}); truncated ${omitted} chars; full output saved to ${savedPath}] ...`
			: `\n... [smart-distilled (${ratioNote}); truncated ${omitted} chars] ...`;
		const maxBody = Math.max(0, maxChars - note.length);
		const body = res.text.length > maxBody ? safeSlice(res.text, maxBody) : res.text;
		return `${body}${note}`;
	}

	// Single-line / incompressible blob: head + note + tail (preserves START/END markers)
	const estNoteLen = savedPath ? savedPath.length + 75 : 50;
	const avail = Math.max(40, maxChars - estNoteLen);
	const headBudget = Math.max(20, Math.floor(avail * 0.6));
	const tailBudget = Math.max(15, avail - headBudget);
	const omitted = Math.max(0, fullText.length - headBudget - tailBudget);
	const note = savedPath
		? `\n... [truncated ${omitted} chars; full output saved to ${savedPath}] ...\n`
		: `\n... [truncated ${omitted} chars] ...\n`;
	return `${fullText.slice(0, headBudget)}${note}${fullText.slice(fullText.length - tailBudget)}`;
}
