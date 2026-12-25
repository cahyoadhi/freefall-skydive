"""Live Animated Excel Builder for Nimbus (Windows COM live UI + macOS/cross-platform openpyxl).

When the user asks Nimbus to create, design, or beautify an Excel spreadsheet
(e.g. financial templates, trackers, invoices, budgets, reports), instead of
fragile blind pixel-clicking across Excel's ribbon, Nimbus:

1. Asks the user's configured model (ChatGPT Codex plan, 0 API key) for a
   structured JSON spreadsheet blueprint (sheets, KPI summary cards with real
   formulas, styled tables, semantic status colors, number formats, and chart).
2. On Windows: drives Microsoft Excel LIVE on screen via COM (`Excel.Application`
   with `Visible = True`, `ScreenUpdating = True`) so the user literally watches
   the banner, KPI cards, table headers, rows, status colors, borders, formulas,
   column widths, and chart build automatically in real time!
3. On macOS (and as an automatic fallback): builds the exact same styled `.xlsx`
   via `openpyxl` (including formulas, borders, colors, number formats, and
   charts) and opens it directly in Microsoft Excel / Numbers.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable

from .providers import chatgpt
from .redact import redact

# Curated high-contrast corporate palettes (hex RGB without '#')
THEMES: dict[str, dict[str, str]] = {
    "navy": {
        "title_bg": "1B365D",
        "title_fg": "FFFFFF",
        "subtitle_bg": "E8EEF5",
        "subtitle_fg": "334155",
        "section_bg": "EDF2F7",
        "section_fg": "1B365D",
        "header_bg": "24476E",
        "header_fg": "FFFFFF",
        "zebra_bg": "F8FAFC",
        "row_bg": "FFFFFF",
        "total_bg": "DBEAFE",
        "total_fg": "0F172A",
        "border_inner": "CBD5E1",
        "border_outer": "1B365D",
        "kpi_bg": "F8FAFC",
        "kpi_label": "475569",
        "kpi_value": "0F172A",
        "accents": ("0284C7", "059669", "DC2626", "4F46E5"),
    },
    "emerald": {
        "title_bg": "064E3B",
        "title_fg": "FFFFFF",
        "subtitle_bg": "ECFDF5",
        "subtitle_fg": "065F46",
        "section_bg": "D1FAE5",
        "section_fg": "064E3B",
        "header_bg": "047857",
        "header_fg": "FFFFFF",
        "zebra_bg": "F0FDF4",
        "row_bg": "FFFFFF",
        "total_bg": "D1FAE5",
        "total_fg": "064E3B",
        "border_inner": "A7F3D0",
        "border_outer": "065F46",
        "kpi_bg": "F0FDF4",
        "kpi_label": "065F46",
        "kpi_value": "022C22",
        "accents": ("059669", "0284C7", "D97706", "7C3AED"),
    },
    "slate": {
        "title_bg": "0F172A",
        "title_fg": "FFFFFF",
        "subtitle_bg": "F1F5F9",
        "subtitle_fg": "334155",
        "section_bg": "E2E8F0",
        "section_fg": "0F172A",
        "header_bg": "334155",
        "header_fg": "FFFFFF",
        "zebra_bg": "F8FAFC",
        "row_bg": "FFFFFF",
        "total_bg": "E2E8F0",
        "total_fg": "0F172A",
        "border_inner": "CBD5E1",
        "border_outer": "1E293B",
        "kpi_bg": "F8FAFC",
        "kpi_label": "475569",
        "kpi_value": "0F172A",
        "accents": ("0EA5E9", "10B981", "EF4444", "8B5CF6"),
    },
    "indigo": {
        "title_bg": "312E81",
        "title_fg": "FFFFFF",
        "subtitle_bg": "EEF2FF",
        "subtitle_fg": "3730A3",
        "section_bg": "E0E7FF",
        "section_fg": "312E81",
        "header_bg": "4338CA",
        "header_fg": "FFFFFF",
        "zebra_bg": "F5F7FF",
        "row_bg": "FFFFFF",
        "total_bg": "E0E7FF",
        "total_fg": "1E1B4B",
        "border_inner": "C7D2FE",
        "border_outer": "312E81",
        "kpi_bg": "F5F7FF",
        "kpi_label": "4338CA",
        "kpi_value": "1E1B4B",
        "accents": ("4F46E5", "10B981", "F43F5E", "0EA5E9"),
    },
    "teal": {
        "title_bg": "134E4A",
        "title_fg": "FFFFFF",
        "subtitle_bg": "F0FDFA",
        "subtitle_fg": "115E59",
        "section_bg": "CCFBF1",
        "section_fg": "134E4A",
        "header_bg": "0F766E",
        "header_fg": "FFFFFF",
        "zebra_bg": "F0FDFA",
        "row_bg": "FFFFFF",
        "total_bg": "CCFBF1",
        "total_fg": "134E4A",
        "border_inner": "99F6E4",
        "border_outer": "115E59",
        "kpi_bg": "F0FDFA",
        "kpi_label": "115E59",
        "kpi_value": "042F2E",
        "accents": ("0D9488", "0284C7", "E11D48", "7C3AED"),
    },
}

_POSITIVE_TOKENS = (
    "pemasukan",
    "income",
    "masuk",
    "lunas",
    "paid",
    "done",
    "selesai",
    "profit",
    "surplus",
    "aman",
    "aktif",
    "active",
    "tercapai",
    "ok",
)
_NEGATIVE_TOKENS = (
    "pengeluaran",
    "expense",
    "keluar",
    "belum",
    "unpaid",
    "overdue",
    "rugi",
    "defisit",
    "deficit",
    "telat",
    "late",
    "batal",
    "cancel",
    "habis",
)
_WARN_TOKENS = ("pending", "proses", "cicil", "sebagian", "partial", "warning", "hampir", "draft")

_EXCEL_WORDS = re.compile(
    r"\b(excel|spreadsheet|xlsx|workbook|worksheet|sheet)\b",
    re.I,
)
_BUILD_WORDS = re.compile(
    r"\b(buat\w*|bikin\w*|create|make|build|generate|design|desain|template|tabel\w*|table\w*|"
    r"laporan|report|keuangan|finance|financial|budget\w*|anggaran|cashflow|arus kas|kas|"
    r"stok|inventory|invoice|faktur|absen\w*|jadwal|schedule|tracker|dashboard|"
    r"border|warna\w*|color\w*|rapi\w*|bagus\w*|cantik\w*|jelek|format\w*|rumus|formula\w*|"
    r"grafik|chart|kolom|baris|tambah\w*|ubah\w*|edit|perbaik\w*|fix|rekap\w*|penjualan|sales)\b",
    re.I,
)
_WEB_SHEET_EXCLUSION = re.compile(
    r"\b(google\s*sheet\w*|gsheet\w*|docs\.google|di\s+chrome|di\s+browser|shopee|tokopedia)\b",
    re.I,
)
_CLOSE_ONLY = re.compile(
    r"^\s*(tutup|close|keluar|exit|quit|minimize|simpan|save)\b",
    re.I,
)


def is_excel_build_request(
    text: str,
    *,
    open_windows: list[tuple[int, str, str]] | None = None,
    recent_history: list[tuple[str, str]] | None = None,
) -> bool:
    """True when the user is asking to build, design, or restyle a local Excel spreadsheet."""
    s = (text or "").strip()
    if not s or _WEB_SHEET_EXCLUSION.search(s):
        return False
    has_build = bool(_BUILD_WORDS.search(s))
    if not has_build:
        return False
    if _CLOSE_ONLY.search(s) and not re.search(r"\b(buat|bikin|create|template|tabel|border|warna)\b", s, re.I):
        return False
    if _EXCEL_WORDS.search(s):
        return True
    # Follow-up while Excel is open or was just used in the previous turn
    excel_open = any("excel" in (exe or "").lower() or "excel" in (title or "").lower() for _, title, exe in (open_windows or []))
    recent_excel = any("excel" in (q or "").lower() or ".xlsx" in (a or "").lower() for q, a in (recent_history or [])[-2:])
    if (excel_open or recent_excel) and re.search(
        r"\b(border|warna|tabel|table|kolom|baris|rumus|formula|grafik|chart|jelek|rapi\w*|bagus\w*|sheet|template|keuangan)\b",
        s,
        re.I,
    ):
        return True
    return False


def hex_to_ole_bgr(hex_color: str) -> int:
    """Convert '#RRGGBB' or 'RRGGBB' to Windows OLE/COM BGR integer (`R + G*256 + B*65536`)."""
    h = hex_color.strip().lstrip("#")
    if len(h) != 6:
        return 0
    r = int(h[0:2], 16)
    g = int(h[2:4], 16)
    b = int(h[4:6], 16)
    return r | (g << 8) | (b << 16)


def col_letter(col_idx: int) -> str:
    """1-based column index -> Excel column letters ('A', 'B', ..., 'AA')."""
    out = []
    n = max(1, int(col_idx))
    while n > 0:
        n, rem = divmod(n - 1, 26)
        out.append(chr(65 + rem))
    return "".join(reversed(out))


def sanitize_sheet_name(name: str, fallback: str = "Sheet1") -> str:
    cleaned = re.sub(r"[\\/*?:\[\]]", " ", str(name or "")).strip()
    cleaned = re.sub(r"\s+", " ", cleaned)
    return (cleaned[:31] or fallback)


def sanitize_filename(name: str, fallback: str = "Nimbus_Workbook.xlsx") -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._ -]", "", str(name or "")).strip().replace(" ", "_")
    if not cleaned:
        cleaned = fallback
    if not cleaned.lower().endswith(".xlsx"):
        cleaned += ".xlsx"
    return cleaned


def _semantic_status_style(val: Any) -> tuple[str, str] | None:
    """Return (bg_hex, fg_hex) pill styling for common semantic status / cashflow cells."""
    if not isinstance(val, str):
        return None
    low = val.strip().lower()
    if not low or len(low) > 24:
        return None
    if any(tok == low or low.startswith(tok + " ") for tok in _POSITIVE_TOKENS):
        return ("DCFCE7", "166534")
    if any(tok == low or low.startswith(tok + " ") for tok in _NEGATIVE_TOKENS):
        return ("FEE2E2", "991B1B")
    if any(tok == low or low.startswith(tok + " ") for tok in _WARN_TOKENS):
        return ("FEF3C7", "92400E")
    return None


def _default_output_path(filename: str) -> Path:
    docs = Path.home() / "Documents" / "Nimbus"
    docs.mkdir(parents=True, exist_ok=True)
    base = sanitize_filename(filename)
    candidate = docs / base
    if not candidate.exists():
        return candidate
    stem = candidate.stem
    for idx in range(2, 100):
        alt = docs / f"{stem}_{idx}.xlsx"
        if not alt.exists():
            return alt
    return docs / f"{stem}_{int(time.time())}.xlsx"


def _extract_json_object(text: str) -> dict[str, Any]:
    s = (text or "").strip()
    if not s:
        raise ValueError("Empty model response")
    # Strip markdown code fences if present
    fence = re.search(r"```(?:json)?\s*(\{.*\})\s*```", s, re.S | re.I)
    if fence:
        s = fence.group(1)
    else:
        start = s.find("{")
        end = s.rfind("}")
        if start != -1 and end != -1 and end > start:
            s = s[start : end + 1]
    obj = json.loads(s)
    if not isinstance(obj, dict):
        raise ValueError("Blueprint must be a JSON object")
    return obj


BLUEPRINT_SYSTEM_PROMPT = """You are an elite Microsoft Excel financial & business template designer.
Return ONLY a single valid JSON object (no prose, no markdown fences, no commentary) describing a clean, executive-grade Excel workbook matching the user's request and language.

JSON schema:
{
  "filename": "Template_Keuangan_Pribadi.xlsx",
  "theme": "navy" | "emerald" | "slate" | "indigo" | "teal",
  "summary": "1-2 short natural sentences in the user's language explaining what was built.",
  "sheets": [
    {
      "name": "Transaksi & Ringkasan",
      "title": "TEMPLATE KEUANGAN PRIBADI BULANAN",
      "subtitle": "Periode: Januari 2026 · Otomatis dengan Rumus & Ringkasan",
      "kpis": [
        {"label": "Total Pemasukan", "formula": "=SUMIF(D10:D19,\"Pemasukan\",E10:E19)", "format": "\"Rp \"#,##0", "accent": 1},
        {"label": "Total Pengeluaran", "formula": "=SUMIF(D10:D19,\"Pengeluaran\",E10:E19)", "format": "\"Rp \"#,##0", "accent": 2},
        {"label": "Saldo Bersih", "formula": "=A6-C6", "format": "\"Rp \"#,##0", "accent": 0},
        {"label": "Rasio Tabungan", "formula": "=IF(A6>0,(A6-C6)/A6,0)", "format": "0.0%", "accent": 3}
      ],
      "tables": [
        {
          "title": "DAFTAR TRANSAKSI BULANAN",
          "headers": ["Tanggal", "Kategori", "Deskripsi", "Tipe", "Jumlah", "Catatan"],
          "formats": ["@", "@", "@", "@", "\"Rp \"#,##0", "@"],
          "alignments": ["center", "left", "left", "center", "right", "left"],
          "rows": [
            ["01 Jan 2026", "Gaji", "Gaji Bulanan Utama", "Pemasukan", 12000000, "Transfer bank"],
            ["03 Jan 2026", "Makanan", "Belanja Kebutuhan Dapur", "Pengeluaran", 1850000, "Supermarket"]
          ],
          "total_label": "TOTAL",
          "sum_cols": [4]
        },
        {
          "title": "RINGKASAN PER KATEGORI",
          "headers": ["Kategori", "Anggaran", "Realisasi", "Sisa", "Status"],
          "formats": ["@", "\"Rp \"#,##0", "\"Rp \"#,##0", "\"Rp \"#,##0", "@"],
          "alignments": ["left", "right", "right", "right", "center"],
          "rows": [
            ["Makanan", 2500000, 1850000, "=B{r}-C{r}", "=IF(D{r}>=0,\"Aman\",\"Defisit\")"]
          ],
          "total_label": "TOTAL ANGGARAN",
          "sum_cols": [1, 2, 3]
        }
      ],
      "chart": {
        "title": "Anggaran vs Realisasi",
        "type": "column",
        "table_index": 1,
        "label_col": 0,
        "value_cols": [1, 2]
      }
    }
  ]
}

CRITICAL DESIGN & FORMULA RULES:
1. Language & Currency: Match the user's language (Indonesian -> Bahasa Indonesia + "\"Rp \"#,##0"; English -> English + "$#,##0"; Arabic -> Arabic).
2. Row Layout (so your formulas are 100% EXACT):
   - Row 1-2: Title banner (merged)
   - Row 3: Subtitle
   - Row 4: Blank spacer
   - If `kpis` is non-empty (up to 4 cards):
     * Row 5 = KPI labels, Row 6 = KPI values!
     * Card 0 spans cols A:B (value in A6), Card 1 spans C:D (value in C6), Card 2 spans E:F (value in E6), Card 3 spans G:H (value in G6)!
     * Row 7 = Blank spacer
     * First table starts at Row 8 (Row 8 = section title, Row 9 = column headers, Row 10 = first data row)!
   - If `kpis` is empty:
     * First table starts at Row 5 (Row 5 = section title, Row 6 = column headers, Row 7 = first data row)!
3. Inside `rows`, you may use `{r}` in any formula string (e.g. `"=B{r}-C{r}"` or `"=IF(D{r}>=0,\"Aman\",\"Defisit\")"`) and the renderer automatically substitutes `{r}` with that row's exact Excel row number!
4. Inside `kpis`, you may use `{t0_start}` and `{t0_end}` (e.g. `"=SUMIF(D{t0_start}:D{t0_end},\"Pemasukan\",E{t0_start}:E{t0_end})"`) and `{t1_start}`/`{t1_end}` so KPI formulas ALWAYS point to exact data rows even if row counts change!
5. Include 6-12 realistic, well-structured sample rows in the main table and 4-6 rows in any summary/budget table so the template immediately looks rich, clear, and genuinely useful.
6. Put numeric values as actual JSON numbers (e.g. `12000000`, never `"Rp 12.000.000"` as string) so Excel formulas calculate properly!
7. `sum_cols` is a list of 0-based column indices in that table to auto-sum in the Total row.
8. Include 1-2 sheets max (keep it crisp, focused, and easy to understand at a glance).
9. Return ONLY valid JSON.
"""


def _fallback_finance_blueprint(prompt_text: str) -> dict[str, Any]:
    """Guaranteed high-quality fallback if the LLM JSON call fails."""
    is_en = bool(re.search(r"\b(finance|budget|expense|income|create|build)\b", prompt_text, re.I)) and not bool(
        re.search(r"\b(keuangan|buat|bikin|uang|bulanan|pemasukan|pengeluaran)\b", prompt_text, re.I)
    )
    if is_en:
        return {
            "filename": "Personal_Finance_Template.xlsx",
            "theme": "navy",
            "summary": "Created a formatted Personal Finance workbook in Excel with KPI summary cards, transaction log, category budget table, formulas, and a comparison chart.",
            "sheets": [
                {
                    "name": "Finance Dashboard",
                    "title": "PERSONAL FINANCE & BUDGET TEMPLATE",
                    "subtitle": "Monthly Overview · Live Formulas, Borders & Visual Summary",
                    "kpis": [
                        {"label": "Total Income", "formula": '=SUMIF(D{t0_start}:D{t0_end},"Income",E{t0_start}:E{t0_end})', "format": "$#,##0", "accent": 1},
                        {"label": "Total Expenses", "formula": '=SUMIF(D{t0_start}:D{t0_end},"Expense",E{t0_start}:E{t0_end})', "format": "$#,##0", "accent": 2},
                        {"label": "Net Balance", "formula": "=A6-C6", "format": "$#,##0", "accent": 0},
                        {"label": "Savings Rate", "formula": "=IF(A6>0,(A6-C6)/A6,0)", "format": "0.0%", "accent": 3},
                    ],
                    "tables": [
                        {
                            "title": "MONTHLY TRANSACTIONS",
                            "headers": ["Date", "Category", "Description", "Type", "Amount", "Notes"],
                            "formats": ["@", "@", "@", "@", "$#,##0", "@"],
                            "alignments": ["center", "left", "left", "center", "right", "left"],
                            "rows": [
                                ["01 Jan 2026", "Salary", "Monthly Primary Salary", "Income", 5200, "Direct deposit"],
                                ["03 Jan 2026", "Freelance", "Design Consulting", "Income", 950, "Client invoice #104"],
                                ["04 Jan 2026", "Housing", "Apartment Rent", "Expense", 1650, "Auto-pay"],
                                ["06 Jan 2026", "Food", "Groceries & Dining", "Expense", 540, "Weekly market"],
                                ["10 Jan 2026", "Utilities", "Electricity & Internet", "Expense", 190, "Monthly bills"],
                                ["14 Jan 2026", "Transport", "Fuel & Transit Pass", "Expense", 210, "Commute"],
                                ["18 Jan 2026", "Savings", "Index Fund Transfer", "Expense", 1100, "Long-term goal"],
                                ["22 Jan 2026", "Lifestyle", "Gym & Subscriptions", "Expense", 145, "Recurring"],
                            ],
                            "total_label": "TOTAL VOLUME",
                            "sum_cols": [4],
                        },
                        {
                            "title": "CATEGORY BUDGET VS ACTUAL",
                            "headers": ["Category", "Budget", "Actual", "Remaining", "Status"],
                            "formats": ["@", "$#,##0", "$#,##0", "$#,##0", "@"],
                            "alignments": ["left", "right", "right", "right", "center"],
                            "rows": [
                                ["Housing", 1700, '=SUMIF(B{t0_start}:B{t0_end},A{r},E{t0_start}:E{t0_end})', "=B{r}-C{r}", '=IF(D{r}>=0,"OK","Over")'],
                                ["Food", 650, '=SUMIF(B{t0_start}:B{t0_end},A{r},E{t0_start}:E{t0_end})', "=B{r}-C{r}", '=IF(D{r}>=0,"OK","Over")'],
                                ["Utilities", 250, '=SUMIF(B{t0_start}:B{t0_end},A{r},E{t0_start}:E{t0_end})', "=B{r}-C{r}", '=IF(D{r}>=0,"OK","Over")'],
                                ["Transport", 300, '=SUMIF(B{t0_start}:B{t0_end},A{r},E{t0_start}:E{t0_end})', "=B{r}-C{r}", '=IF(D{r}>=0,"OK","Over")'],
                                ["Lifestyle", 200, '=SUMIF(B{t0_start}:B{t0_end},A{r},E{t0_start}:E{t0_end})', "=B{r}-C{r}", '=IF(D{r}>=0,"OK","Over")'],
                            ],
                            "total_label": "TOTAL BUDGET",
                            "sum_cols": [1, 2, 3],
                        },
                    ],
                    "chart": {"title": "Budget vs Actual", "type": "column", "table_index": 1, "label_col": 0, "value_cols": [1, 2]},
                }
            ],
        }
    return {
        "filename": "Template_Keuangan_Pribadi.xlsx",
        "theme": "navy",
        "summary": "Template keuangan sudah dibuat langsung di Microsoft Excel lengkap dengan kartu ringkasan KPI, tabel transaksi, tabel anggaran per kategori, border rapi, warna otomatis, rumus SUM/SUMIF, dan grafik.",
        "sheets": [
            {
                "name": "Keuangan Bulanan",
                "title": "TEMPLATE KEUANGAN PRIBADI BULANAN",
                "subtitle": "Otomatis dengan Rumus SUM/SUMIF · Border & Warna Terstruktur",
                "kpis": [
                    {"label": "Total Pemasukan", "formula": '=SUMIF(D{t0_start}:D{t0_end},"Pemasukan",E{t0_start}:E{t0_end})', "format": '"Rp "#,##0', "accent": 1},
                    {"label": "Total Pengeluaran", "formula": '=SUMIF(D{t0_start}:D{t0_end},"Pengeluaran",E{t0_start}:E{t0_end})', "format": '"Rp "#,##0', "accent": 2},
                    {"label": "Saldo Bersih", "formula": "=A6-C6", "format": '"Rp "#,##0', "accent": 0},
                    {"label": "Rasio Tabungan", "formula": "=IF(A6>0,(A6-C6)/A6,0)", "format": "0.0%", "accent": 3},
                ],
                "tables": [
                    {
                        "title": "CATATAN TRANSAKSI HARIAN",
                        "headers": ["Tanggal", "Kategori", "Deskripsi", "Tipe", "Jumlah", "Catatan"],
                        "formats": ["@", "@", "@", "@", '"Rp "#,##0', "@"],
                        "alignments": ["center", "left", "left", "center", "right", "left"],
                        "rows": [
                            ["01 Jan 2026", "Gaji", "Gaji Bulanan Utama", "Pemasukan", 12000000, "Transfer payroll"],
                            ["03 Jan 2026", "Sampingan", "Proyek Freelance", "Pemasukan", 2500000, "Lunas transfer"],
                            ["04 Jan 2026", "Tempat Tinggal", "Sewa / Cicilan Rumah", "Pengeluaran", 3500000, "Autodebet"],
                            ["06 Jan 2026", "Makanan", "Belanja Dapur & Makan", "Pengeluaran", 2100000, "Kebutuhan bulanan"],
                            ["09 Jan 2026", "Tagihan", "Listrik, Air & Internet", "Pengeluaran", 850000, "Token + WiFi"],
                            ["12 Jan 2026", "Transportasi", "BBM, Tol & Parkir", "Pengeluaran", 750000, "Operasional kerja"],
                            ["15 Jan 2026", "Tabungan", "Dana Darurat & Investasi", "Pengeluaran", 3000000, "Reksa dana"],
                            ["20 Jan 2026", "Hiburan", "Langganan & Nongkrong", "Pengeluaran", 650000, "Weekend"],
                        ],
                        "total_label": "TOTAL TRANSAKSI",
                        "sum_cols": [4],
                    },
                    {
                        "title": "ANGGARAN VS REALISASI PER KATEGORI",
                        "headers": ["Kategori", "Anggaran", "Realisasi", "Sisa", "Status"],
                        "formats": ["@", '"Rp "#,##0', '"Rp "#,##0', '"Rp "#,##0', "@"],
                        "alignments": ["left", "right", "right", "right", "center"],
                        "rows": [
                            ["Tempat Tinggal", 3500000, '=SUMIF(B{t0_start}:B{t0_end},A{r},E{t0_start}:E{t0_end})', "=B{r}-C{r}", '=IF(D{r}>=0,"Aman","Defisit")'],
                            ["Makanan", 2500000, '=SUMIF(B{t0_start}:B{t0_end},A{r},E{t0_start}:E{t0_end})', "=B{r}-C{r}", '=IF(D{r}>=0,"Aman","Defisit")'],
                            ["Tagihan", 1000000, '=SUMIF(B{t0_start}:B{t0_end},A{r},E{t0_start}:E{t0_end})', "=B{r}-C{r}", '=IF(D{r}>=0,"Aman","Defisit")'],
                            ["Transportasi", 1000000, '=SUMIF(B{t0_start}:B{t0_end},A{r},E{t0_start}:E{t0_end})', "=B{r}-C{r}", '=IF(D{r}>=0,"Aman","Defisit")'],
                            ["Hiburan", 800000, '=SUMIF(B{t0_start}:B{t0_end},A{r},E{t0_start}:E{t0_end})', "=B{r}-C{r}", '=IF(D{r}>=0,"Aman","Defisit")'],
                        ],
                        "total_label": "TOTAL ANGGARAN",
                        "sum_cols": [1, 2, 3],
                    },
                ],
                "chart": {"title": "Anggaran vs Realisasi", "type": "column", "table_index": 1, "label_col": 0, "value_cols": [1, 2]},
            }
        ],
    }


def _compute_sheet_layout(sheet: dict[str, Any]) -> dict[str, Any]:
    """Compute exact row coordinates for KPIs and every table so `{r}` and `{tN_start}` resolve cleanly."""
    kpis = list(sheet.get("kpis") or [])[:4]
    tables = list(sheet.get("tables") or [])
    max_cols = max([len(t.get("headers") or []) for t in tables] + [len(kpis) * 2] + [6])
    max_cols = min(max(max_cols, 4), 14)

    cur_row = 5
    kpi_row = None
    if kpis:
        kpi_row = 5  # labels row 5, values row 6
        cur_row = 8

    table_layouts: list[dict[str, Any]] = []
    tokens: dict[str, str] = {}
    for idx, tbl in enumerate(tables):
        headers = list(tbl.get("headers") or [])
        rows = list(tbl.get("rows") or [])
        if not headers:
            continue
        sec_row = cur_row if tbl.get("title") else None
        header_row = (cur_row + 1) if sec_row else cur_row
        data_start = header_row + 1
        data_end = data_start + max(len(rows), 1) - 1
        has_total = bool(tbl.get("total_label") or tbl.get("sum_cols"))
        total_row = (data_end + 1) if has_total else None
        tokens[f"t{idx}_header"] = str(header_row)
        tokens[f"t{idx}_start"] = str(data_start)
        tokens[f"t{idx}_end"] = str(data_end)
        if total_row:
            tokens[f"t{idx}_total"] = str(total_row)
        table_layouts.append(
            {
                "table": tbl,
                "sec_row": sec_row,
                "header_row": header_row,
                "data_start": data_start,
                "data_end": data_end,
                "total_row": total_row,
                "ncols": len(headers),
            }
        )
        cur_row = (total_row or data_end) + 3

    return {
        "max_cols": max_cols,
        "kpis": kpis,
        "kpi_row": kpi_row,
        "tables": table_layouts,
        "tokens": tokens,
    }


def _resolve_formula(val: Any, row_num: int, tokens: dict[str, str]) -> Any:
    if not isinstance(val, str):
        return val
    out = val.replace("{r}", str(row_num))
    for k, v in tokens.items():
        out = out.replace("{" + k + "}", v)
    return out


async def generate_excel_blueprint(
    prompt_text: str,
    cfg,
    *,
    recent_history: list[tuple[str, str]] | None = None,
    active_snapshot: str = "",
) -> dict[str, Any]:
    """Generate a tailored JSON spreadsheet blueprint using the user's Codex ChatGPT plan (0 API key)."""
    user_parts = [f"User request: {prompt_text}"]
    if getattr(cfg, "stt_language", ""):
        user_parts.append(f"Preferred language code: {cfg.stt_language}")
    if recent_history:
        hist = "; ".join(f"{q[:70]} -> {a[:80]}" for q, a in recent_history[-3:])
        user_parts.append(f"Recent context: {hist}")
    if active_snapshot:
        user_parts.append(f"Current active Excel sheet snapshot (preserve/upgrade useful data if relevant):\n{active_snapshot}")
    full_prompt = "\n\n".join(user_parts)

    try:
        provider_spec = str(getattr(cfg, "provider", "chatgpt:default") or "chatgpt:default")
        if provider_spec.startswith(("chatgpt:", "codex:")):
            model_name = provider_spec.split(":", 1)[1].strip()
            if model_name in ("", "default"):
                model_name = ""
            planner = chatgpt.create(model_name, cfg)
            client = await planner._client()
            thread_params: dict[str, Any] = {
                "ephemeral": True,
                "sandbox": "read-only",
                "approvalPolicy": "never",
                "baseInstructions": BLUEPRINT_SYSTEM_PROMPT,
            }
            if model_name:
                thread_params["model"] = model_name
            started = await client.request("thread/start", thread_params, timeout=20)
            thread_id = str(((started or {}).get("thread") or {}).get("id") or "")
            if not thread_id:
                raise RuntimeError("Codex started no thread")
            queue = client.subscribe(thread_id)
            chunks: list[str] = []
            try:
                turn_params: dict[str, Any] = {
                    "threadId": thread_id,
                    "input": [{"type": "text", "text": full_prompt}],
                    "effort": "low",
                }
                await client.request("turn/start", turn_params, timeout=30)
                async with asyncio.timeout(45.0):
                    while True:
                        msg = await queue.get()
                        if msg is None:
                            break
                        method = msg.get("method")
                        params = msg.get("params") or {}
                        if method == "item/agentMessage/delta":
                            chunks.append(str(params.get("delta") or ""))
                        elif method == "turn/completed":
                            break
                        elif method == "error" and not params.get("willRetry"):
                            break
            finally:
                client.unsubscribe(thread_id)
            raw_text = "".join(chunks).strip()
            if raw_text:
                bp = _extract_json_object(raw_text)
                if isinstance(bp.get("sheets"), list) and bp["sheets"]:
                    return bp
    except Exception:
        pass
    return _fallback_finance_blueprint(prompt_text)


def read_active_excel_snapshot_win32() -> str:
    """Read a lightweight preview of the currently open Excel sheet on Windows (if any)."""
    if sys.platform != "win32":
        return ""
    try:
        import pythoncom
        import win32com.client

        pythoncom.CoInitialize()
        try:
            excel = win32com.client.GetActiveObject("Excel.Application")
            wb = excel.ActiveWorkbook
            ws = excel.ActiveSheet
            if wb is None or ws is None:
                return ""
            used = ws.UsedRange
            rows = min(int(used.Rows.Count), 25)
            cols = min(int(used.Columns.Count), 10)
            if rows <= 1 and cols <= 1 and not used.Value:
                return ""
            lines = [f"Workbook: {wb.Name}, Sheet: {ws.Name}"]
            for r in range(1, rows + 1):
                vals = []
                for c in range(1, cols + 1):
                    v = used.Cells(r, c).Value
                    vals.append("" if v is None else str(v)[:40])
                if any(vals):
                    lines.append(" | ".join(vals))
            return "\n".join(lines[:22])
        finally:
            pythoncom.CoUninitialize()
    except Exception:
        return ""


_COM_BUSY_HRESULTS = frozenset({-2147418111, -2147417846, -2147418110})


def _com_retry(fn, retries: int = 35, delay: float = 0.12):
    """Retry transient Excel COM busy errors (`RPC_E_CALL_REJECTED` / `RETRYLATER`)."""
    last_exc = None
    for attempt in range(retries):
        try:
            return fn()
        except Exception as exc:
            hresult = getattr(exc, "hresult", None)
            if hresult is None and getattr(exc, "args", None):
                hresult = exc.args[0]
            if hresult in _COM_BUSY_HRESULTS and attempt + 1 < retries:
                last_exc = exc
                time.sleep(delay)
                continue
            raise
    if last_exc is not None:
        raise last_exc


def _wait_excel_ready(excel, timeout_s: float = 4.0) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        try:
            if getattr(excel, "Ready", True):
                return
        except Exception:
            pass
        time.sleep(0.12)


def _render_live_win32_com(
    blueprint: dict[str, Any],
    *,
    save_path: Path,
    speed: str = "fast",
    killswitch: Any = None,
    on_step: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """Drive Microsoft Excel LIVE on screen via COM so the user watches every piece animate in!"""
    import ctypes
    import pythoncom
    import win32com.client

    def stopped() -> bool:
        return bool(killswitch is not None and getattr(killswitch, "stopped", False))

    # Row animation pacing: fast enough to feel snappy, visible enough to watch live!
    row_delay = 0.08 if speed == "slow" else (0.055 if speed == "default" else 0.035)
    block_delay = row_delay * 2.2

    theme = THEMES.get(str(blueprint.get("theme") or "navy").lower(), THEMES["navy"])
    sheets_spec = list(blueprint.get("sheets") or [])
    if not sheets_spec:
        raise ValueError("Blueprint has no sheets")

    pythoncom.CoInitialize()
    try:
        excel = None
        try:
            excel = win32com.client.GetActiveObject("Excel.Application")
            _com_retry(lambda: excel.Workbooks.Count, retries=8, delay=0.1)
        except Exception:
            excel = win32com.client.DispatchEx("Excel.Application")

        _com_retry(lambda: setattr(excel, "Visible", True))
        _com_retry(lambda: setattr(excel, "DisplayAlerts", False))
        _com_retry(lambda: setattr(excel, "ScreenUpdating", True))
        try:
            _com_retry(lambda: setattr(excel, "WindowState", -4137), retries=5)  # xlMaximized
        except Exception:
            pass

        # Bring Excel visibly to foreground on Windows
        try:
            hwnd = int(_com_retry(lambda: excel.Hwnd, retries=5))
            user32 = ctypes.WinDLL("user32", use_last_error=True)
            if user32.IsIconic(hwnd):
                user32.ShowWindow(hwnd, 9)
            user32.keybd_event(0x12, 0, 0, 0)
            user32.keybd_event(0x12, 0, 2, 0)
            user32.SetForegroundWindow(hwnd)
        except Exception:
            pass

        _wait_excel_ready(excel, 3.0)

        # Reuse an empty unsaved Book if already open; otherwise add a fresh workbook
        wb = None
        try:
            active_wb = _com_retry(lambda: excel.ActiveWorkbook, retries=5)
            if active_wb is not None and not getattr(active_wb, "Path", ""):
                used_val = _com_retry(lambda: active_wb.ActiveSheet.UsedRange.Value, retries=5)
                if used_val is None:
                    wb = active_wb
        except Exception:
            wb = None
        if wb is None:
            wb = _com_retry(lambda: excel.Workbooks.Add())
        time.sleep(0.35)
        _wait_excel_ready(excel, 3.5)

        # Trim extra default sheets if more than 1
        while _com_retry(lambda: wb.Worksheets.Count) > 1:
            _com_retry(lambda: wb.Worksheets(wb.Worksheets.Count).Delete())

        for s_idx, s_spec in enumerate(sheets_spec):
            if stopped():
                break
            ws = _com_retry(
                lambda: wb.Worksheets(1)
                if s_idx == 0
                else wb.Worksheets.Add(After=wb.Worksheets(wb.Worksheets.Count))
            )
            _com_retry(lambda: setattr(ws, "Name", sanitize_sheet_name(s_spec.get("name"), f"Sheet{s_idx + 1}")))
            _com_retry(lambda: ws.Activate())

            # Clean executive canvas: hide raw gridlines so colored tables & borders shine
            try:
                _com_retry(lambda: setattr(excel.ActiveWindow, "DisplayGridlines", False), retries=5)
            except Exception:
                pass

            layout = _compute_sheet_layout(s_spec)
            max_cols = layout["max_cols"]
            last_col_let = col_letter(max_cols)
            tokens = layout["tokens"]

            def _apply_font():
                ws.Cells.Font.Name = "Segoe UI"
                ws.Cells.Font.Size = 10

            _com_retry(_apply_font)

            # 1. Title Banner (Rows 1-2)
            def _draw_title():
                title_rng = ws.Range(f"A1:{last_col_let}2")
                title_rng.Merge()
                title_rng.Select()
                title_rng.Value = str(s_spec.get("title") or ws.Name).upper()
                title_rng.Interior.Color = hex_to_ole_bgr(theme["title_bg"])
                title_rng.Font.Color = hex_to_ole_bgr(theme["title_fg"])
                title_rng.Font.Size = 15
                title_rng.Font.Bold = True
                title_rng.HorizontalAlignment = -4131  # xlLeft
                title_rng.VerticalAlignment = -4108  # xlCenter
                title_rng.IndentLevel = 1
                ws.Rows("1:2").RowHeight = 20

            _com_retry(_draw_title)
            time.sleep(block_delay)

            # 2. Subtitle Bar (Row 3)
            subtitle = str(s_spec.get("subtitle") or "").strip()
            if subtitle:
                def _draw_sub():
                    sub_rng = ws.Range(f"A3:{last_col_let}3")
                    sub_rng.Merge()
                    sub_rng.Select()
                    sub_rng.Value = subtitle
                    sub_rng.Interior.Color = hex_to_ole_bgr(theme["subtitle_bg"])
                    sub_rng.Font.Color = hex_to_ole_bgr(theme["subtitle_fg"])
                    sub_rng.Font.Size = 9.5
                    sub_rng.Font.Italic = True
                    sub_rng.VerticalAlignment = -4108
                    sub_rng.IndentLevel = 1
                    ws.Rows(3).RowHeight = 20

                _com_retry(_draw_sub)
                time.sleep(row_delay)
            _com_retry(lambda: setattr(ws.Rows(4), "RowHeight", 10))

            # 3. KPI Summary Cards (Rows 5-6)
            kpis = layout["kpis"]
            if kpis and not stopped():
                def _prep_kpi_rows():
                    ws.Rows(5).RowHeight = 20
                    ws.Rows(6).RowHeight = 30
                    ws.Rows(7).RowHeight = 12

                _com_retry(_prep_kpi_rows)
                accents = theme["accents"]
                for k_idx, kpi in enumerate(kpis):
                    if stopped():
                        break
                    c1 = col_letter(k_idx * 2 + 1)
                    c2 = col_letter(k_idx * 2 + 2)
                    accent_hex = accents[int(kpi.get("accent", k_idx)) % len(accents)]

                    def _draw_kpi(_c1=c1, _c2=c2, _kpi=kpi, _accent=accent_hex, _idx=k_idx):
                        lbl_rng = ws.Range(f"{_c1}5:{_c2}5")
                        lbl_rng.Merge()
                        lbl_rng.Value = str(_kpi.get("label") or f"KPI {_idx + 1}").upper()
                        lbl_rng.Interior.Color = hex_to_ole_bgr(theme["kpi_bg"])
                        lbl_rng.Font.Color = hex_to_ole_bgr(theme["kpi_label"])
                        lbl_rng.Font.Size = 8.5
                        lbl_rng.Font.Bold = True
                        lbl_rng.IndentLevel = 1
                        lbl_rng.VerticalAlignment = -4108

                        val_rng = ws.Range(f"{_c1}6:{_c2}6")
                        val_rng.Merge()
                        val_rng.Select()
                        raw_f = _resolve_formula(_kpi.get("formula", 0), 6, tokens)
                        if isinstance(raw_f, str) and raw_f.startswith("="):
                            val_rng.Formula = raw_f
                        else:
                            val_rng.Value = raw_f
                        if _kpi.get("format"):
                            val_rng.NumberFormat = str(_kpi["format"])
                        val_rng.Interior.Color = hex_to_ole_bgr(theme["kpi_bg"])
                        val_rng.Font.Color = hex_to_ole_bgr(theme["kpi_value"])
                        val_rng.Font.Size = 14
                        val_rng.Font.Bold = True
                        val_rng.IndentLevel = 1
                        val_rng.VerticalAlignment = -4108

                        card_rng = ws.Range(f"{_c1}5:{_c2}6")
                        for edge in (7, 9, 10):  # Left, Bottom, Right
                            card_rng.Borders(edge).LineStyle = 1
                            card_rng.Borders(edge).Weight = 2
                            card_rng.Borders(edge).Color = hex_to_ole_bgr(theme["border_inner"])
                        card_rng.Borders(8).LineStyle = 1  # xlEdgeTop
                        card_rng.Borders(8).Weight = -4138  # xlMedium
                        card_rng.Borders(8).Color = hex_to_ole_bgr(_accent)

                    _com_retry(_draw_kpi)
                    time.sleep(block_delay)

            # 4. Styled Data Tables
            for t_info in layout["tables"]:
                if stopped():
                    break
                tbl = t_info["table"]
                headers = list(tbl.get("headers") or [])
                formats = list(tbl.get("formats") or [])
                aligns = list(tbl.get("alignments") or [])
                rows = list(tbl.get("rows") or [])
                ncols = t_info["ncols"]
                t_last = col_letter(ncols)

                # Section banner
                if t_info["sec_row"] is not None:
                    sr = t_info["sec_row"]

                    def _draw_sec(_sr=sr, _last=t_last, _title=str(tbl.get("title") or "").upper()):
                        sec_rng = ws.Range(f"A{_sr}:{_last}{_sr}")
                        sec_rng.Merge()
                        sec_rng.Select()
                        sec_rng.Value = _title
                        sec_rng.Interior.Color = hex_to_ole_bgr(theme["section_bg"])
                        sec_rng.Font.Color = hex_to_ole_bgr(theme["section_fg"])
                        sec_rng.Font.Size = 10
                        sec_rng.Font.Bold = True
                        sec_rng.IndentLevel = 1
                        sec_rng.VerticalAlignment = -4108
                        ws.Rows(_sr).RowHeight = 24

                    _com_retry(_draw_sec)
                    time.sleep(row_delay)

                # Column Headers
                hr = t_info["header_row"]

                def _draw_hdr(_hr=hr, _last=t_last, _headers=headers, _aligns=aligns):
                    hdr_rng = ws.Range(f"A{_hr}:{_last}{_hr}")
                    hdr_rng.Select()
                    for c_idx, h_text in enumerate(_headers, start=1):
                        cell = ws.Cells(_hr, c_idx)
                        cell.Value = str(h_text)
                        al = (_aligns[c_idx - 1] if c_idx - 1 < len(_aligns) else "left").lower()
                        cell.HorizontalAlignment = -4108 if al == "center" else (-4152 if al == "right" else -4131)
                        if al == "left":
                            cell.IndentLevel = 1
                    hdr_rng.Interior.Color = hex_to_ole_bgr(theme["header_bg"])
                    hdr_rng.Font.Color = hex_to_ole_bgr(theme["header_fg"])
                    hdr_rng.Font.Bold = True
                    hdr_rng.Font.Size = 10
                    hdr_rng.VerticalAlignment = -4108
                    ws.Rows(_hr).RowHeight = 26

                _com_retry(_draw_hdr)
                time.sleep(block_delay)

                # Rows — animated row-by-row live on screen!
                for r_offset, row_vals in enumerate(rows):
                    if stopped():
                        break
                    r_num = t_info["data_start"] + r_offset
                    bg_hex = theme["zebra_bg"] if r_offset % 2 == 1 else theme["row_bg"]

                    def _draw_row(_r=r_num, _last=t_last, _vals=row_vals, _bg=bg_hex, _nc=ncols, _fmts=formats, _als=aligns):
                        row_rng = ws.Range(f"A{_r}:{_last}{_r}")
                        row_rng.Select()
                        row_rng.Interior.Color = hex_to_ole_bgr(_bg)
                        ws.Rows(_r).RowHeight = 22
                        for c_idx in range(1, _nc + 1):
                            val = _vals[c_idx - 1] if c_idx - 1 < len(_vals) else ""
                            resolved = _resolve_formula(val, _r, tokens)
                            cell = ws.Cells(_r, c_idx)
                            if isinstance(resolved, str) and resolved.startswith("="):
                                cell.Formula = resolved
                            else:
                                cell.Value = resolved
                            fmt = _fmts[c_idx - 1] if c_idx - 1 < len(_fmts) else ""
                            if fmt and fmt != "@":
                                try:
                                    cell.NumberFormat = fmt
                                except Exception:
                                    pass
                            al = (_als[c_idx - 1] if c_idx - 1 < len(_als) else "left").lower()
                            cell.HorizontalAlignment = -4108 if al == "center" else (-4152 if al == "right" else -4131)
                            cell.VerticalAlignment = -4108
                            if al == "left":
                                cell.IndentLevel = 1
                            pill = _semantic_status_style(
                                resolved if not (isinstance(resolved, str) and resolved.startswith("=")) else cell.Value
                            )
                            if pill:
                                cell.Interior.Color = hex_to_ole_bgr(pill[0])
                                cell.Font.Color = hex_to_ole_bgr(pill[1])
                                cell.Font.Bold = True

                    _com_retry(_draw_row)
                    time.sleep(row_delay)

                # Total Row
                if t_info["total_row"] is not None and not stopped():
                    tr = t_info["total_row"]

                    def _draw_total(_tr=tr, _last=t_last, _tbl=tbl, _ti=t_info, _nc=ncols, _fmts=formats):
                        tot_rng = ws.Range(f"A{_tr}:{_last}{_tr}")
                        tot_rng.Select()
                        ws.Cells(_tr, 1).Value = str(_tbl.get("total_label") or "TOTAL")
                        sum_cols = set(int(i) for i in (_tbl.get("sum_cols") or []))
                        for c_idx in sum_cols:
                            if 0 <= c_idx < _nc:
                                cl = col_letter(c_idx + 1)
                                cell = ws.Cells(_tr, c_idx + 1)
                                cell.Formula = f"=SUM({cl}{_ti['data_start']}:{cl}{_ti['data_end']})"
                                fmt = _fmts[c_idx] if c_idx < len(_fmts) else ""
                                if fmt and fmt != "@":
                                    try:
                                        cell.NumberFormat = fmt
                                    except Exception:
                                        pass
                                cell.HorizontalAlignment = -4152  # xlRight
                        tot_rng.Interior.Color = hex_to_ole_bgr(theme["total_bg"])
                        tot_rng.Font.Color = hex_to_ole_bgr(theme["total_fg"])
                        tot_rng.Font.Bold = True
                        tot_rng.VerticalAlignment = -4108
                        ws.Rows(_tr).RowHeight = 25

                    _com_retry(_draw_total)
                    time.sleep(block_delay)

                # Crisp Table Borders (inner thin, outer medium, double bottom on Total)
                end_r = t_info["total_row"] or t_info["data_end"]

                def _draw_borders(_hr=hr, _er=end_r, _last=t_last, _tr=t_info["total_row"]):
                    full_tbl = ws.Range(f"A{_hr}:{_last}{_er}")
                    full_tbl.Select()
                    for b_id in (11, 12):  # xlInsideVertical, xlInsideHorizontal
                        try:
                            full_tbl.Borders(b_id).LineStyle = 1
                            full_tbl.Borders(b_id).Weight = 2  # xlThin
                            full_tbl.Borders(b_id).Color = hex_to_ole_bgr(theme["border_inner"])
                        except Exception:
                            pass
                    for b_id in (7, 8, 9, 10):  # Left, Top, Bottom, Right
                        full_tbl.Borders(b_id).LineStyle = 1
                        full_tbl.Borders(b_id).Weight = -4138  # xlMedium
                        full_tbl.Borders(b_id).Color = hex_to_ole_bgr(theme["border_outer"])
                    if _tr is not None:
                        tr_rng = ws.Range(f"A{_tr}:{_last}{_tr}")
                        tr_rng.Borders(8).LineStyle = 1
                        tr_rng.Borders(8).Weight = 2
                        tr_rng.Borders(8).Color = hex_to_ole_bgr(theme["border_outer"])
                        tr_rng.Borders(9).LineStyle = -4119  # xlDouble
                        tr_rng.Borders(9).Color = hex_to_ole_bgr(theme["border_outer"])

                _com_retry(_draw_borders)
                time.sleep(row_delay)

            # 5. AutoFit Columns with comfortable breathing room
            def _autofit():
                for c_idx in range(1, max_cols + 1):
                    col = ws.Columns(c_idx)
                    col.AutoFit()
                    try:
                        cur_w = float(col.ColumnWidth)
                        col.ColumnWidth = max(13.0, min(cur_w + 5.0, 42.0))
                    except Exception:
                        pass

            _com_retry(_autofit)
            time.sleep(row_delay)

            # 6. Optional Native Chart placed cleanly to the right of the tables
            chart_spec = s_spec.get("chart")
            if isinstance(chart_spec, dict) and layout["tables"] and not stopped():
                try:
                    t_idx = int(chart_spec.get("table_index", len(layout["tables"]) - 1))
                    t_idx = max(0, min(t_idx, len(layout["tables"]) - 1))
                    ct = layout["tables"][t_idx]
                    val_cols = [int(v) for v in (chart_spec.get("value_cols") or [1]) if 0 <= int(v) < ct["ncols"]]
                    lbl_col = int(chart_spec.get("label_col", 0))
                    if val_cols and 0 <= lbl_col < ct["ncols"]:
                        def _add_chart():
                            c_start = col_letter(lbl_col + 1)
                            c_end = col_letter(max(val_cols) + 1)
                            src_rng = ws.Range(f"{c_start}{ct['header_row']}:{c_end}{ct['data_end']}")
                            anchor_left = float(ws.Columns(max_cols + 2).Left)
                            anchor_top = float(ws.Rows(ct["sec_row"] or ct["header_row"]).Top)
                            chart_obj = ws.ChartObjects().Add(anchor_left, anchor_top, 380, 250)
                            chart_type_map = {"column": 51, "bar": 57, "line": 4, "pie": 5}
                            chart_obj.Chart.ChartType = chart_type_map.get(
                                str(chart_spec.get("type") or "column").lower(), 51
                            )
                            chart_obj.Chart.SetSourceData(src_rng)
                            chart_obj.Chart.HasTitle = True
                            chart_obj.Chart.ChartTitle.Text = str(chart_spec.get("title") or "Ringkasan Grafik")

                        _com_retry(_add_chart)
                        time.sleep(block_delay)
                except Exception:
                    pass

            _com_retry(lambda: ws.Range("A1").Select())

        # Return to first sheet and save copy to Documents/Nimbus
        _com_retry(lambda: wb.Worksheets(1).Activate())
        _com_retry(lambda: wb.Worksheets(1).Range("A1").Select())
        save_path.parent.mkdir(parents=True, exist_ok=True)
        try:
            _com_retry(lambda: wb.SaveAs(str(save_path), FileFormat=51), retries=10)
        except Exception:
            pass
        _com_retry(lambda: setattr(excel, "DisplayAlerts", True), retries=5)
        return {"ok": True, "engine": "win32_com_live", "path": str(save_path)}
    finally:
        pythoncom.CoUninitialize()


def _render_openpyxl_and_open(
    blueprint: dict[str, Any],
    *,
    save_path: Path,
    open_after: bool = True,
) -> dict[str, Any]:
    """Cross-platform styled `.xlsx` builder via openpyxl (macOS primary, Windows fallback)."""
    from openpyxl import Workbook
    from openpyxl.chart import BarChart, LineChart, PieChart, Reference
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

    theme = THEMES.get(str(blueprint.get("theme") or "navy").lower(), THEMES["navy"])
    wb = Workbook()
    sheets_spec = list(blueprint.get("sheets") or [])
    if not sheets_spec:
        raise ValueError("Blueprint has no sheets")

    thin_side = Side(style="thin", color=theme["border_inner"])
    med_outer = Side(style="medium", color=theme["border_outer"])
    double_bottom = Side(style="double", color=theme["border_outer"])

    for s_idx, s_spec in enumerate(sheets_spec):
        ws = wb.active if s_idx == 0 else wb.create_sheet()
        ws.title = sanitize_sheet_name(s_spec.get("name"), f"Sheet{s_idx + 1}")
        ws.views.sheetView[0].showGridLines = False

        layout = _compute_sheet_layout(s_spec)
        max_cols = layout["max_cols"]
        last_col = col_letter(max_cols)
        tokens = layout["tokens"]

        # Title Banner
        ws.merge_cells(f"A1:{last_col}2")
        c = ws["A1"]
        c.value = str(s_spec.get("title") or ws.title).upper()
        c.fill = PatternFill("solid", fgColor=theme["title_bg"])
        c.font = Font(name="Calibri", size=15, bold=True, color=theme["title_fg"])
        c.alignment = Alignment(horizontal="left", vertical="center", indent=1)
        ws.row_dimensions[1].height = 20
        ws.row_dimensions[2].height = 20

        # Subtitle
        subtitle = str(s_spec.get("subtitle") or "").strip()
        if subtitle:
            ws.merge_cells(f"A3:{last_col}3")
            sc = ws["A3"]
            sc.value = subtitle
            sc.fill = PatternFill("solid", fgColor=theme["subtitle_bg"])
            sc.font = Font(name="Calibri", size=10, italic=True, color=theme["subtitle_fg"])
            sc.alignment = Alignment(horizontal="left", vertical="center", indent=1)
            ws.row_dimensions[3].height = 20
        ws.row_dimensions[4].height = 10

        # KPI Cards
        kpis = layout["kpis"]
        if kpis:
            ws.row_dimensions[5].height = 20
            ws.row_dimensions[6].height = 30
            ws.row_dimensions[7].height = 12
            accents = theme["accents"]
            for k_idx, kpi in enumerate(kpis):
                c1_i, c2_i = k_idx * 2 + 1, k_idx * 2 + 2
                c1, c2 = col_letter(c1_i), col_letter(c2_i)
                accent_hex = accents[int(kpi.get("accent", k_idx)) % len(accents)]
                top_accent = Side(style="medium", color=accent_hex)

                ws.merge_cells(f"{c1}5:{c2}5")
                lc = ws[f"{c1}5"]
                lc.value = str(kpi.get("label") or f"KPI {k_idx + 1}").upper()
                lc.font = Font(name="Calibri", size=9, bold=True, color=theme["kpi_label"])
                lc.alignment = Alignment(horizontal="left", vertical="center", indent=1)

                ws.merge_cells(f"{c1}6:{c2}6")
                vc = ws[f"{c1}6"]
                vc.value = _resolve_formula(kpi.get("formula", 0), 6, tokens)
                if kpi.get("format"):
                    vc.number_format = str(kpi["format"])
                vc.font = Font(name="Calibri", size=14, bold=True, color=theme["kpi_value"])
                vc.alignment = Alignment(horizontal="left", vertical="center", indent=1)

                for rr in (5, 6):
                    for cc in (c1_i, c2_i):
                        cell = ws.cell(rr, cc)
                        cell.fill = PatternFill("solid", fgColor=theme["kpi_bg"])
                        cell.border = Border(
                            top=top_accent if rr == 5 else None,
                            bottom=thin_side if rr == 6 else None,
                            left=thin_side if cc == c1_i else None,
                            right=thin_side if cc == c2_i else None,
                        )

        # Tables
        col_widths: dict[int, float] = {}
        for t_info in layout["tables"]:
            tbl = t_info["table"]
            headers = list(tbl.get("headers") or [])
            formats = list(tbl.get("formats") or [])
            aligns = list(tbl.get("alignments") or [])
            rows = list(tbl.get("rows") or [])
            ncols = t_info["ncols"]
            t_last = col_letter(ncols)

            if t_info["sec_row"] is not None:
                sr = t_info["sec_row"]
                ws.merge_cells(f"A{sr}:{t_last}{sr}")
                sc = ws[f"A{sr}"]
                sc.value = str(tbl.get("title") or "").upper()
                sc.fill = PatternFill("solid", fgColor=theme["section_bg"])
                sc.font = Font(name="Calibri", size=10, bold=True, color=theme["section_fg"])
                sc.alignment = Alignment(horizontal="left", vertical="center", indent=1)
                ws.row_dimensions[sr].height = 24

            hr = t_info["header_row"]
            ws.row_dimensions[hr].height = 26
            for c_idx, h_text in enumerate(headers, start=1):
                cell = ws.cell(hr, c_idx, str(h_text))
                cell.fill = PatternFill("solid", fgColor=theme["header_bg"])
                cell.font = Font(name="Calibri", size=10, bold=True, color=theme["header_fg"])
                al = (aligns[c_idx - 1] if c_idx - 1 < len(aligns) else "left").lower()
                cell.alignment = Alignment(
                    horizontal=al if al in ("left", "center", "right") else "left",
                    vertical="center",
                    indent=1 if al == "left" else 0,
                )
                col_widths[c_idx] = max(col_widths.get(c_idx, 12.0), len(str(h_text)) + 6.0)

            for r_offset, row_vals in enumerate(rows):
                r_num = t_info["data_start"] + r_offset
                ws.row_dimensions[r_num].height = 22
                bg_hex = theme["zebra_bg"] if r_offset % 2 == 1 else theme["row_bg"]
                for c_idx in range(1, ncols + 1):
                    val = row_vals[c_idx - 1] if c_idx - 1 < len(row_vals) else ""
                    resolved = _resolve_formula(val, r_num, tokens)
                    cell = ws.cell(r_num, c_idx, resolved)
                    cell.fill = PatternFill("solid", fgColor=bg_hex)
                    cell.font = Font(name="Calibri", size=10, color="0F172A")
                    fmt = formats[c_idx - 1] if c_idx - 1 < len(formats) else ""
                    if fmt and fmt != "@":
                        cell.number_format = fmt
                    al = (aligns[c_idx - 1] if c_idx - 1 < len(aligns) else "left").lower()
                    cell.alignment = Alignment(
                        horizontal=al if al in ("left", "center", "right") else "left",
                        vertical="center",
                        indent=1 if al == "left" else 0,
                    )
                    pill = _semantic_status_style(resolved)
                    if pill:
                        cell.fill = PatternFill("solid", fgColor=pill[0])
                        cell.font = Font(name="Calibri", size=10, bold=True, color=pill[1])
                    est = 16.0 if (isinstance(resolved, (int, float)) or (isinstance(resolved, str) and resolved.startswith("="))) else len(str(resolved)) + 5.0
                    col_widths[c_idx] = max(col_widths.get(c_idx, 12.0), min(est, 40.0))

            if t_info["total_row"] is not None:
                tr = t_info["total_row"]
                ws.row_dimensions[tr].height = 25
                ws.cell(tr, 1, str(tbl.get("total_label") or "TOTAL"))
                sum_cols = set(int(i) for i in (tbl.get("sum_cols") or []))
                for c_idx in range(1, ncols + 1):
                    cell = ws.cell(tr, c_idx)
                    if (c_idx - 1) in sum_cols:
                        cl = col_letter(c_idx)
                        cell.value = f"=SUM({cl}{t_info['data_start']}:{cl}{t_info['data_end']})"
                        fmt = formats[c_idx - 1] if c_idx - 1 < len(formats) else ""
                        if fmt and fmt != "@":
                            cell.number_format = fmt
                        cell.alignment = Alignment(horizontal="right", vertical="center")
                    else:
                        cell.alignment = Alignment(horizontal="left", vertical="center")
                    cell.fill = PatternFill("solid", fgColor=theme["total_bg"])
                    cell.font = Font(name="Calibri", size=10, bold=True, color=theme["total_fg"])

            end_r = t_info["total_row"] or t_info["data_end"]
            for rr in range(hr, end_r + 1):
                for cc in range(1, ncols + 1):
                    is_tot = t_info["total_row"] is not None and rr == t_info["total_row"]
                    ws.cell(rr, cc).border = Border(
                        left=med_outer if cc == 1 else thin_side,
                        right=med_outer if cc == ncols else thin_side,
                        top=med_outer if rr == hr else (Side(style="thin", color=theme["border_outer"]) if is_tot else thin_side),
                        bottom=double_bottom if is_tot else (med_outer if rr == end_r else thin_side),
                    )

        for c_idx in range(1, max_cols + 1):
            ws.column_dimensions[col_letter(c_idx)].width = max(14.0, col_widths.get(c_idx, 14.0))

        # Native Chart
        chart_spec = s_spec.get("chart")
        if isinstance(chart_spec, dict) and layout["tables"]:
            try:
                t_idx = max(0, min(int(chart_spec.get("table_index", len(layout["tables"]) - 1)), len(layout["tables"]) - 1))
                ct = layout["tables"][t_idx]
                val_cols = [int(v) for v in (chart_spec.get("value_cols") or [1]) if 0 <= int(v) < ct["ncols"]]
                lbl_col = int(chart_spec.get("label_col", 0))
                if val_cols and 0 <= lbl_col < ct["ncols"]:
                    kind = str(chart_spec.get("type") or "column").lower()
                    chart = PieChart() if kind == "pie" else (LineChart() if kind == "line" else BarChart())
                    if isinstance(chart, BarChart):
                        chart.type = "bar" if kind == "bar" else "col"
                    chart.title = str(chart_spec.get("title") or "Chart")
                    chart.width = 14
                    chart.height = 9
                    data_ref = Reference(ws, min_col=min(val_cols) + 1, max_col=max(val_cols) + 1, min_row=ct["header_row"], max_row=ct["data_end"])
                    cats_ref = Reference(ws, min_col=lbl_col + 1, min_row=ct["data_start"], max_row=ct["data_end"])
                    chart.add_data(data_ref, titles_from_data=True)
                    chart.set_categories(cats_ref)
                    ws.add_chart(chart, f"{col_letter(max_cols + 2)}{ct['sec_row'] or ct['header_row']}")
            except Exception:
                pass

    save_path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(str(save_path))

    if open_after:
        try:
            if sys.platform == "win32":
                os.startfile(str(save_path))  # type: ignore[attr-defined]
            elif sys.platform == "darwin":
                # Prefer Microsoft Excel if installed, else default handler (Numbers/LibreOffice)
                if Path("/Applications/Microsoft Excel.app").exists():
                    subprocess.Popen(["open", "-a", "Microsoft Excel", str(save_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                else:
                    subprocess.Popen(["open", str(save_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            else:
                subprocess.Popen(["xdg-open", str(save_path)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except Exception:
            pass

    return {"ok": True, "engine": "openpyxl", "path": str(save_path)}


async def build_live_excel(
    prompt_text: str,
    cfg,
    *,
    speed: str = "fast",
    killswitch: Any = None,
    recent_history: list[tuple[str, str]] | None = None,
    on_step: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    """End-to-end live Excel creation: design blueprint with AI -> animate live in Excel on screen!"""
    snapshot = await asyncio.to_thread(read_active_excel_snapshot_win32) if sys.platform == "win32" else ""
    if on_step:
        on_step("Designing spreadsheet layout & formulas…")
    blueprint = await generate_excel_blueprint(
        prompt_text,
        cfg,
        recent_history=recent_history,
        active_snapshot=snapshot,
    )
    save_path = _default_output_path(str(blueprint.get("filename") or "Nimbus_Workbook.xlsx"))

    if on_step:
        on_step("Building live in Microsoft Excel…")

    result: dict[str, Any]
    if sys.platform == "win32":
        try:
            result = await asyncio.to_thread(
                _render_live_win32_com,
                blueprint,
                save_path=save_path,
                speed=speed,
                killswitch=killswitch,
                on_step=on_step,
            )
        except Exception as exc:
            # Automatic zero-failure fallback to openpyxl + open in Excel
            result = await asyncio.to_thread(_render_openpyxl_and_open, blueprint, save_path=save_path, open_after=True)
            result["com_fallback_reason"] = redact(str(exc))
    else:
        result = await asyncio.to_thread(_render_openpyxl_and_open, blueprint, save_path=save_path, open_after=True)

    summary = str(blueprint.get("summary") or "").strip() or f"Workbook created and opened in Excel ({save_path.name})."
    result["summary"] = f"{summary}\nSaved: {save_path}"
    return result
