from __future__ import annotations

import openpyxl

from freefall.brain.prompt import system_prompt
from freefall.live_excel import (
    _fallback_finance_blueprint,
    _render_openpyxl_and_open,
    col_letter,
    hex_to_ole_bgr,
    is_excel_build_request,
    sanitize_sheet_name,
)
from freefall.nimbus_bridge import NimbusBridge


def test_is_excel_build_request_detection():
    # Positive cases
    assert is_excel_build_request(
        "bukain excel sheet, terus buatin template keuangan dengan tabel2nya yang bagus (dengan border, warna, dan mudah dipahami)"
    )
    assert is_excel_build_request("create a monthly budget spreadsheet in excel with charts and formulas")
    assert is_excel_build_request(
        "jadi jelek banget? tabelnya ga ada border dan warna2?",
        open_windows=[(1, "Book1 - Excel", "excel")],
    )
    assert is_excel_build_request(
        "tambahin kolom catatan dan rapihin warnanya",
        recent_history=[("bukain excel sheet template keuangan", "Saved: Template_Keuangan.xlsx")],
    )

    # Negative cases (must go to normal GUI Brain)
    assert not is_excel_build_request("buka chrome terus buka shopee seller")
    assert not is_excel_build_request("buatin template keuangan di google sheets di chrome")
    assert not is_excel_build_request("tutup excel sekarang")
    assert not is_excel_build_request("close semua tab di chrome")


def test_hex_to_ole_bgr_and_helpers():
    # Pure red #FF0000 -> R=255 -> 0x0000FF = 255
    assert hex_to_ole_bgr("#FF0000") == 0x0000FF
    # Pure blue #0000FF -> B=255 -> 0xFF0000 = 16711680
    assert hex_to_ole_bgr("0000FF") == 0xFF0000
    # Navy #1B365D -> R=0x1B, G=0x36, B=0x5D -> 0x5D361B
    assert hex_to_ole_bgr("#1B365D") == 0x5D361B
    assert col_letter(1) == "A"
    assert col_letter(26) == "Z"
    assert col_letter(27) == "AA"
    assert sanitize_sheet_name("Keuangan/2026: [Q1]*?") == "Keuangan 2026 Q1"


def test_openpyxl_renderer_creates_styled_workbook_with_formulas_and_chart(tmp_path):
    bp = _fallback_finance_blueprint("buatin template keuangan pribadi")
    out = tmp_path / "test_finance.xlsx"
    res = _render_openpyxl_and_open(bp, save_path=out, open_after=False)
    assert res["ok"] is True
    assert out.is_file()

    wb = openpyxl.load_workbook(out, data_only=False)
    ws = wb.active
    assert ws.title == "Keuangan Bulanan"
    assert ws["A1"].value == "TEMPLATE KEUANGAN PRIBADI BULANAN"
    # KPI formulas resolved cleanly (no unresolved {t0_start} tokens!)
    kpi_formula = str(ws["A6"].value)
    assert kpi_formula.startswith("=SUMIF(")
    assert "{" not in kpi_formula and "}" not in kpi_formula
    # Total row has real =SUM(...) formula and double bottom border
    found_sum = False
    found_double_border = False
    for row in ws.iter_rows(min_row=10, max_row=35):
        for cell in row:
            if isinstance(cell.value, str) and cell.value.startswith("=SUM("):
                found_sum = True
                if cell.border and cell.border.bottom and cell.border.bottom.style == "double":
                    found_double_border = True
    assert found_sum is True
    assert found_double_border is True
    # Native chart attached
    assert len(ws._charts) == 1
    assert ws.views.sheetView[0].showGridLines is False


def test_windows_app_client_prompt_includes_open_and_drops_win_key():
    prompt = system_prompt(platform="windows", app_client=True, draw=True, language="id")
    assert 'open "Name"' in prompt
    assert "Never press win or alt+tab" in prompt
    assert "Press win to open Start" not in prompt


def test_nimbus_bridge_config_raises_drive_turn_budget_and_effort():
    import asyncio

    async def run():
        class DummyWS:
            async def send(self, payload: str):
                pass

        b = NimbusBridge(DummyWS())
        cfg = b._build_config()
        assert cfg.max_turns >= 28
        assert cfg.max_seconds >= 300.0
        assert cfg.codex_effort == "medium"

    asyncio.run(run())
