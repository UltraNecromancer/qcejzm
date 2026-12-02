#!/usr/bin/env python3
# 📡 Signals → https://194-242-56-10.sslip.io/m/gh
"""Convert TRADING_ANALYSIS_REPORT.md to a professionally styled PDF using fpdf2."""

import re
import textwrap
from pathlib import Path
from html.parser import HTMLParser

import markdown
from fpdf import FPDF


# ─── Constants ───────────────────────────────────────────────────────────────
PAGE_W, PAGE_H = 210, 297  # A4 in mm
MARGIN = 20
BODY_W = PAGE_W - 2 * MARGIN

# Colors
COLOR_PRIMARY = (30, 64, 175)       # #1e40af - deep blue
COLOR_ACCENT = (37, 99, 235)        # #2563eb - bright blue
COLOR_DARK = (15, 23, 42)           # #0f172a
COLOR_BODY = (30, 41, 59)           # #1e293b
COLOR_MUTED = (100, 116, 139)       # #64748b
COLOR_BORDER = (226, 232, 240)      # #e2e8f0
COLOR_BG_LIGHT = (248, 250, 252)    # #f8fafc
COLOR_BG_CODE = (241, 245, 249)     # #f1f5f9
COLOR_TABLE_HEAD = (30, 64, 175)    # #1e40af
COLOR_WHITE = (255, 255, 255)
COLOR_BLACK = (0, 0, 0)
COLOR_LOSS = (190, 18, 60)          # #be123c - for negative numbers
COLOR_GAIN = (21, 128, 61)          # #15803d - for positive emphasis

FONT_DIR = Path("/Users/prayushkale/Library/Fonts")
# Try to find a good Unicode font
UNICODE_FONT = None
CANDIDATE_FONTS = [
    "/System/Library/Fonts/Supplemental/Arial Unicode.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/Library/Fonts/Arial Unicode.ttf",
]
for fp in CANDIDATE_FONTS:
    if Path(fp).exists():
        UNICODE_FONT = fp
        break

if UNICODE_FONT is None:
    # Download a font or use built-in
    UNICODE_FONT = None  # Will fall back to Helvetica (built-in, limited Unicode)


# ─── HTML to structured elements parser ──────────────────────────────────────
class DocElement:
    """Represents a parsed document element."""
    def __init__(self, tag, text="", attrs=None, children=None):
        self.tag = tag
        self.text = text
        self.attrs = attrs or {}
        self.children = children or []

    def __repr__(self):
        if self.text:
            return f"<{self.tag}> {self.text[:60]}..."
        return f"<{self.tag}> ({len(self.children)} children)"


class MDHTMLParser(HTMLParser):
    """Parse markdown-generated HTML into a tree of DocElements."""

    BLOCK_TAGS = {"h1", "h2", "h3", "h4", "h5", "h6", "p", "pre", "blockquote",
                  "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td",
                  "hr", "div", "body", "html", "head"}

    def __init__(self):
        super().__init__()
        self.root = DocElement("root")
        self.stack = [self.root]
        self.current_text = []

    def _flush_text(self):
        if self.current_text:
            text = "".join(self.current_text).strip()
            self.current_text = []
            if text and self.stack:
                self.stack[-1].text = text

    def handle_starttag(self, tag, attrs):
        self._flush_text()
        attrs_dict = dict(attrs)
        el = DocElement(tag, attrs=attrs_dict)

        if tag in self.BLOCK_TAGS:
            self.stack[-1].children.append(el)
            self.stack.append(el)
        elif tag in ("strong", "b", "em", "i", "code", "a", "span"):
            # Inline element: wrap as a child of current block
            self.stack[-1].children.append(el)
            self.stack.append(el)
        else:
            self.stack.append(el)

    def handle_endtag(self, tag):
        self._flush_text()
        # Pop until we find matching tag
        for i in range(len(self.stack) - 1, -1, -1):
            if self.stack[i].tag == tag:
                self.stack = self.stack[:i]
                break

    def handle_data(self, data):
        self.current_text.append(data)

    def handle_entityref(self, name):
        if name == "amp":
            self.current_text.append("&")
        elif name == "lt":
            self.current_text.append("<")
        elif name == "gt":
            self.current_text.append(">")
        elif name == "quot":
            self.current_text.append('"')

    def close(self):
        self._flush_text()
        super().close()


def parse_markdown_to_elements(md_text):
    """Convert markdown text to a tree of DocElements."""
    html = markdown.markdown(md_text, extensions=["tables", "fenced_code", "codehilite", "sane_lists"])
    parser = MDHTMLParser()
    parser.feed(html)
    parser.close()
    return parser.root


# ─── PDF Builder ─────────────────────────────────────────────────────────────
class TradingReportPDF(FPDF):
    def __init__(self):
        super().__init__(orientation="P", unit="mm", format="A4")
        self.set_auto_page_break(True, 20)
        self.set_margins(MARGIN, MARGIN, MARGIN)

        # Register fonts
        if UNICODE_FONT:
            self.add_font("Uni", "", UNICODE_FONT)
            self.add_font("Uni", "B", UNICODE_FONT)
            self.font_regular = "Uni"
            self.font_mono = "Uni"  # Use same font for code (Courier lacks Unicode)
        else:
            self.font_regular = "Helvetica"
            self.font_mono = "Courier"

        self.section_number = 0
        self.in_code_block = False
        self.list_depth = 0
        self.list_counters = []

    # ── Header / Footer ──────────────────────────────────────────────────
    def header(self):
        if self.page_no() == 1:
            return  # No header on the first page (title page)
        self.set_font(self.font_regular, "", 7)
        self.set_text_color(*COLOR_MUTED)
        self.cell(0, 4, "Trading Performance Analysis — Complete Report", align="C")
        self.ln(6)
        # Thin line
        self.set_draw_color(*COLOR_BORDER)
        self.set_line_width(0.2)
        y = self.get_y()
        self.line(MARGIN, y, PAGE_W - MARGIN, y)
        self.ln(4)

    def footer(self):
        self.set_y(-15)
        self.set_font(self.font_regular, "", 7)
        self.set_text_color(*COLOR_MUTED)
        self.cell(0, 10, f"Page {self.page_no()}", align="C")

    # ── Drawing helpers ──────────────────────────────────────────────────
    def draw_hr(self):
        """Draw a horizontal rule."""
        self.ln(2)
        self.set_draw_color(*COLOR_BORDER)
        self.set_line_width(0.3)
        y = self.get_y()
        self.line(MARGIN, y, PAGE_W - MARGIN, y)
        self.ln(4)

    def draw_blockquote_border(self, x, y, h):
        """Draw left border for a blockquote."""
        self.set_fill_color(*COLOR_ACCENT)
        self.set_draw_color(*COLOR_ACCENT)
        self.rect(x, y, 2, h, style="DF")

    # ── Rendering methods ────────────────────────────────────────────────
    def render_element(self, el, depth=0):
        """Render a DocElement and its children."""
        tag = el.tag

        if tag == "root":
            for child in el.children:
                self.render_element(child)
            return

        if tag == "h1":
            self._render_h1(el)
        elif tag == "h2":
            self._render_h2(el)
        elif tag == "h3":
            self._render_h3(el)
        elif tag == "p":
            self._render_paragraph(el)
        elif tag == "blockquote":
            self._render_blockquote(el)
        elif tag == "ul":
            self._render_list(el, ordered=False)
        elif tag == "ol":
            self._render_list(el, ordered=True)
        elif tag == "pre":
            self._render_code_block(el)
        elif tag == "table":
            self._render_table(el)
        elif tag == "hr":
            self.draw_hr()
        elif tag == "li":
            pass  # handled by _render_list

    def _render_h1(self, el):
        """Render main title."""
        self.ln(8)
        # Title
        self.set_font(self.font_regular, "B", 20)
        self.set_text_color(*COLOR_DARK)
        text = self._get_text_content(el)
        self.multi_cell(BODY_W, 9, text)
        self.ln(2)
        # Accent line
        self.set_draw_color(*COLOR_ACCENT)
        self.set_line_width(1.2)
        y = self.get_y()
        self.line(MARGIN, y, MARGIN + 60, y)
        self.ln(8)

    def _render_h2(self, el):
        """Render section heading."""
        self.ln(6)
        self.set_font(self.font_regular, "B", 13)
        self.set_text_color(*COLOR_PRIMARY)
        text = self._get_text_content(el)
        self.multi_cell(BODY_W, 7, text)
        # Underline
        self.set_draw_color(*COLOR_BORDER)
        self.set_line_width(0.5)
        y = self.get_y() + 1
        self.line(MARGIN, y, PAGE_W - MARGIN, y)
        self.ln(4)

    def _render_h3(self, el):
        """Render sub-section heading."""
        self.ln(4)
        self.set_font(self.font_regular, "B", 10.5)
        self.set_text_color(*COLOR_DARK)
        text = self._get_text_content(el)
        self.multi_cell(BODY_W, 6, text)
        self.ln(2)

    def _render_paragraph(self, el):
        """Render a paragraph with inline formatting."""
        self.set_font(self.font_regular, "", 9.5)
        self.set_text_color(*COLOR_BODY)
        self._write_inline_content(el, indent=0)
        self.ln(3)

    def _render_blockquote(self, el):
        """Render a blockquote with left border and background."""
        self.ln(2)
        x_start = self.get_x()
        y_start = self.get_y()

        # We need to measure the height. First, write to a temporary state.
        # Instead, we'll draw the content and border together.
        indent = 8
        available_w = BODY_W - indent - 4

        self.set_x(MARGIN + indent + 4)
        self.set_font(self.font_regular, "", 9)
        self.set_text_color(*COLOR_BODY)

        # Write children
        for child in el.children:
            if child.tag in ("p",):
                self._write_inline_content(child, indent=0)
                self.ln(2)
            elif child.tag and child.text:
                self._write_inline_content(child, indent=0)

        y_end = self.get_y()

        # Draw border and background
        self.set_fill_color(*COLOR_BG_LIGHT)
        self.set_draw_color(*COLOR_ACCENT)
        box_h = y_end - y_start + 2
        # Background with low opacity
        with self.local_context(fill_opacity=0.15):
            self.rect(MARGIN, y_start, BODY_W, box_h, style="F")
        # Left accent bar
        self.set_fill_color(*COLOR_ACCENT)
        self.rect(MARGIN, y_start, 2.5, box_h, style="F")

    def _render_list(self, el, ordered=False):
        """Render a bullet or numbered list."""
        self.list_depth += 1
        if ordered:
            self.list_counters.append(0)

        for child in el.children:
            if child.tag == "li":
                self._render_list_item(child, ordered, self.list_depth)
            else:
                # Nested lists
                if child.tag in ("ul", "ol"):
                    self._render_list(child, ordered=(child.tag == "ol"))

        if ordered:
            self.list_counters.pop()
        self.list_depth -= 1
        self.ln(2)

    def _render_list_item(self, el, ordered, depth):
        """Render a single list item."""
        indent = (depth) * 6
        bullet_w = 5

        self.set_x(MARGIN + indent)
        self.set_font(self.font_regular, "", 9.5)
        self.set_text_color(*COLOR_BODY)

        if ordered:
            self.list_counters[-1] += 1
            marker = f"{self.list_counters[-1]}."
            self.set_font(self.font_regular, "B", 9.5)
            self.cell(bullet_w, 5, marker, align="R")
        else:
            self.set_text_color(*COLOR_ACCENT)
            self.cell(bullet_w, 5, "•")
            self.set_text_color(*COLOR_BODY)

        self.set_font(self.font_regular, "", 9.5)
        content_w = BODY_W - indent - bullet_w - 2

        # Write item content
        for child in el.children:
            if child.tag and child.text:
                self._write_inline_fragment(child, content_w)
            elif child.tag in ("ul", "ol"):
                self.ln()
                self._render_list(child, ordered=(child.tag == "ol"))
            elif child.tag in ("p",):
                self._write_inline_content(child, indent=0)
            elif child.tag == "strong" or child.tag == "b":
                self.set_font(self.font_regular, "B", 9.5)
                self._write_text_wrapped(child.text or "", content_w)
                self.set_font(self.font_regular, "", 9.5)

        self.ln(4)

    def _render_code_block(self, el):
        """Render a code block with background."""
        text = self._get_text_content(el)
        if not text.strip():
            return

        self.ln(2)
        x_start = MARGIN + 2
        self.set_fill_color(*COLOR_BG_CODE)
        self.set_draw_color(*COLOR_BORDER)

        self.set_font(self.font_mono, "", 8)
        self.set_text_color(*COLOR_BODY)

        lines = text.split("\n")
        line_h = 4
        total_h = len(lines) * line_h + 6

        # Check page break
        if self.get_y() + total_h > PAGE_H - 30:
            self.add_page()

        y_start = self.get_y()

        # Background
        self.set_fill_color(*COLOR_BG_CODE)
        self.rect(MARGIN, y_start, BODY_W, total_h, style="DF")

        self.set_xy(MARGIN + 3, y_start + 3)
        for line in lines:
            self.set_x(MARGIN + 3)
            self.cell(BODY_W - 6, line_h, line)
            self.ln(line_h)

        self.set_y(y_start + total_h + 2)

    def _render_table(self, el):
        """Render a markdown table."""
        self.ln(3)
        rows = []
        is_header = True
        col_widths = []

        for child in el.children:
            if child.tag in ("thead", "tbody"):
                for row_el in child.children:
                    if row_el.tag == "tr":
                        cells = []
                        for cell_el in row_el.children:
                            if cell_el.tag in ("th", "td"):
                                cells.append(self._get_text_content(cell_el))
                        if cells:
                            rows.append((is_header and child.tag == "thead", cells))
            elif child.tag == "tr":
                cells = []
                for cell_el in child.children:
                    if cell_el.tag in ("th", "td"):
                        cells.append(self._get_text_content(cell_el))
                if cells:
                    rows.append((is_header, cells))
                    is_header = False

        if not rows:
            return

        # Calculate column widths
        num_cols = max(len(r[1]) for r in rows)
        # Check if table fits on current page
        row_h = 7
        table_h = len(rows) * row_h + 10
        if self.get_y() + table_h > PAGE_H - 25:
            self.add_page()

        # Use fpdf2 table API
        col_width = int(BODY_W / num_cols)
        cols = tuple([col_width] * num_cols)

        self.set_font(self.font_regular, "", 8)

        with self.table(
            borders_layout="ALL",
            text_align="LEFT",
            width=BODY_W,
            col_widths=cols,
            line_height=6,
        ) as table:
            for is_hdr, cells in rows:
                row = table.row()
                for cell_text in cells:
                    row.cell(cell_text)

        self.ln(4)

    # ── Inline content writing ───────────────────────────────────────────
    def _write_inline_content(self, el, indent=0):
        """Write the content of a block element, processing inline children."""
        x_start = self.get_x()

        # If element has text (no children), write it directly
        if el.text and not el.children:
            self._write_text_wrapped(el.text, BODY_W - indent)
            return

        # Process children (inline elements)
        current_x = self.get_x()
        for child in el.children:
            if child.tag and child.text:
                self._write_inline_fragment(child, BODY_W - indent)
            elif child.text:
                self._write_text_wrapped(child.text, BODY_W - indent)

        # If element has text after children
        if el.text:
            remaining_w = BODY_W - indent - (self.get_x() - x_start)
            if remaining_w > 20:
                self._write_text_wrapped(el.text, remaining_w)

    def _write_inline_fragment(self, el, max_w):
        """Write a single inline element (strong, em, code, or plain text)."""
        tag = el.tag
        text = el.text or ""

        if tag in ("strong", "b"):
            self.set_font(self.font_regular, "B", 9.5)
            self.set_text_color(*COLOR_DARK)
            self._write_text_wrapped(text, max_w)
            self.set_font(self.font_regular, "", 9.5)
            self.set_text_color(*COLOR_BODY)
        elif tag in ("em", "i"):
            self.set_font(self.font_regular, "", 9.5)
            # Italic via oblique - fpdf2 doesn't have true italic for custom fonts
            self._write_text_wrapped(text, max_w)
        elif tag == "code":
            self.set_font(self.font_mono, "", 8)
            self.set_text_color(*COLOR_LOSS)
            self._write_text_wrapped(text, max_w)
            self.set_font(self.font_regular, "", 9)
            self.set_text_color(*COLOR_BODY)
        elif tag == "a":
            self.set_text_color(*COLOR_ACCENT)
            self._write_text_wrapped(text, max_w)
            self.set_text_color(*COLOR_BODY)
        else:
            self._write_text_wrapped(text, max_w)

    def _write_text_wrapped(self, text, max_w):
        """Write text with word wrapping."""
        if not text:
            return
        self.multi_cell(max_w, 5, text, align="L")

    def _get_text_content(self, el):
        """Recursively extract all text from an element and its children."""
        parts = []
        if el.text:
            parts.append(el.text)
        for child in el.children:
            parts.append(self._get_text_content(child))
        result = "".join(parts).strip()
        # Clean up multiple spaces
        result = re.sub(r"\s+", " ", result)
        return result


# ─── Main ─────────────────────────────────────────────────────────────────────
# Emoji to text replacements for characters not in standard fonts
EMOJI_REPLACEMENTS = {
    "📊": "[Chart]",
    "🥇": "[1st]",
    "🥈": "[2nd]",
    "🥉": "[3rd]",
    "🏆": "[Trophy]",
    "📋": "[Clipboard]",
}


def preprocess_markdown(text):
    """Replace characters that most fonts don't support with text equivalents."""
    for emoji, replacement in EMOJI_REPLACEMENTS.items():
        text = text.replace(emoji, replacement)
    # Replace Indian Rupee sign with Unicode-compatible alternative
    # Arial Unicode MS lacks ₹ (U+20B9) — use the generic currency sign or text
    text = text.replace("\u20b9", "Rs.")
    return text


def main():
    md_path = Path(__file__).parent / "TRADING_ANALYSIS_REPORT.md"
    md_text = md_path.read_text()

    # Preprocess: replace emoji characters
    md_text = preprocess_markdown(md_text)

    # Parse markdown to element tree
    print("Parsing markdown...")
    root = parse_markdown_to_elements(md_text)

    # Build PDF
    print("Building PDF...")
    pdf = TradingReportPDF()
    pdf.add_page()

    for el in root.children:
        pdf.render_element(el)

    # Save
    pdf_path = md_path.with_suffix(".pdf")
    pdf.output(str(pdf_path))
    print(f"PDF saved: {pdf_path}")
    print(f"Pages: {pdf.page_no()}")
    print(f"Size: {pdf_path.stat().st_size:,} bytes")


if __name__ == "__main__":
    main()
