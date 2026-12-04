// ==UserScript==
// @name         Odoo+
// @namespace    violentmonkey
// @version      2.250
// @description  Odoo+
// @match        https://staging-fluffy.perp.pl:8443/odoo/*
// @grant        none
// @run-at       document-start
// ==/UserScript==

(function () {
    'use strict';

    const TARGET_LIMIT = 100;
    const MAX_ATTEMPTS = 3;
    const NO_PAGER_GRACE_MS = 150;
    const CHATTER_SELECTOR = '.o-mail-ChatterContainer.o-mail-Form-chatter';
    const SCOPE_SELECTOR = '.o_field_x2many, .o_list_view.o_action';
    const busy = new WeakSet();
    const states = new WeakMap();
    const idleTimers = new WeakMap();
    const collapsibleHandled = new WeakSet();
    const favHandled = new WeakSet();
    const favPending = new WeakSet();
    const favSeen = new WeakMap(); // lista -> czas pierwszego zobaczenia (limit czekania na ustawienie filtra)
    const favGateTimer = new WeakSet();
    const FAV_GATE_MS = 2000;

    const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
    ).set;

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    // Kolejno\u015b\u0107 stan\u00f3w magazynowych (lista "Le\u017cy w magazynie" i panel partii):
    // 1) magazyn WH: data przydatno\u015bci rosn\u0105co, przy tej samej dacie miejsce od najbli\u017cszego (rosn\u0105co),
    // 2) nawa\u017calnia NAW: od najstarszej do najnowszej (data z nazwy miejsca), 3) bazowe BAZ, 4) reszta, 5) kwarantanna.
    function stockLocRank(name) {
        const n = String(name || '');
        if (/kwarantann|\(k\)/i.test(n)) return 4;
        if (/^WH\//.test(n)) return 0;
        if (/^NAW\//.test(n)) return 1;
        if (/^BAZ\//.test(n)) return 2;
        return 3;
    }
    function stockNawDate(name) {
        const m = String(name || '').match(/(\d{2})\.(\d{2})\.(\d{4})/);
        return m ? m[3] + m[2] + m[1] : '99999999';
    }
    // a, b: { loc: pe\u0142na nazwa miejsca, exp: data wa\u017cno\u015bci (surowa, "" = brak), lot: numer partii }
    // partia oznaczona w numerze "(surowiec klienta)" - podpowiadana zawsze na ko\u0144cu i nigdy nie dodawana automatycznie
    function isCustomerLot(lot) {
        return /surowiec\s+klienta/i.test(String(lot || ''));
    }

    function cmpStock(a, b, shortFn) {
        const sl = shortFn || ((x) => x);
        const ca = isCustomerLot(a.lot);
        const cb = isCustomerLot(b.lot);
        if (ca !== cb) return ca ? 1 : -1;
        const ra = stockLocRank(a.loc);
        const rb = stockLocRank(b.loc);
        if (ra !== rb) return ra - rb;
        if (ra === 1) {
            const da = stockNawDate(a.loc);
            const db = stockNawDate(b.loc);
            if (da !== db) return da < db ? -1 : 1;
        }
        const x = a.exp || '9999';
        const y = b.exp || '9999';
        if (x !== y) return x < y ? -1 : 1;
        return (
            sl(a.loc).localeCompare(sl(b.loc), 'pl', { numeric: true }) ||
            String(a.lot || '').localeCompare(String(b.lot || ''), 'pl', { numeric: true })
        );
    }

    // Data wa\u017cno\u015bci partii ("2026-03-05 23:00:00" UTC = p\u00f3\u0142noc lokalna) przeterminowana: dzie\u0144 wa\u017cno\u015bci < dzi\u015b
    // (w sam dzie\u0144 wa\u017cno\u015bci partia jest jeszcze do u\u017cycia). Pusta data = bez terminu = nie przeterminowana.
    function isExpiredRaw(raw) {
        if (!raw) return false;
        const d = new Date(String(raw).replace(' ', 'T') + 'Z');
        if (isNaN(d.getTime())) return false;
        const t = new Date();
        t.setHours(0, 0, 0, 0);
        return d.getTime() < t.getTime();
    }

    const style = document.createElement('style');
    style.textContent = `

/* ===== Kanban "Wewn\u0119trzne": kafelki jak w demie (Z -> Do, badge statusu, data) ===== */
.o_kanban_view.o_action article.o_kanban_record[data-pro-int] {
    background: transparent !important;
    border: 0 !important;
    box-shadow: none !important;
    padding: 0 !important;
    margin: 0 0 8px 0 !important;
    display: block !important;
}
.o_kanban_view.o_action article.o_kanban_record[data-pro-int] {
    position: relative !important;
}
.o_kanban_view.o_action article.o_kanban_record[data-pro-int] > :not(.o_pro_int_card):not(.d-flex.mb-1) {
    display: none !important;
}
/* oryginalny nag\u0142\u00f3wek: zostaje tylko oryginalna gwiazdka (klikalna, w ka\u017cdym statusie) na\u0142o\u017cona na nasz\u0105 kart\u0119 */
.o_kanban_view.o_action article.o_kanban_record[data-pro-int] > .d-flex.mb-1 {
    position: absolute !important;
    top: 10px;
    left: 10px;
    height: 26px;
    margin: 0 !important;
    align-items: center;
    z-index: 2;
}
.o_kanban_view.o_action article.o_kanban_record[data-pro-int] > .d-flex.mb-1 > :not([name="priority"]) {
    display: none !important;
}
.o_kanban_view.o_action article.o_kanban_record[data-pro-int] > .d-flex.mb-1 > [name="priority"] {
    padding: 0 !important;
    font-size: 18px;
}
.o_kanban_view.o_action article.o_kanban_record[data-pro-int] .o_priority_star {
    padding: 4px;
}
/* telefon: ma\u0142e marginesy po bokach */
.o_kanban_view.o_action .o_kanban_renderer:has(> article[data-pro-int]) {
    padding: 6px !important;
    gap: 0 !important;
}
.o_pro_int_card .pi_star_spacer { display: inline-block; width: 24px; flex: 0 0 24px; height: 26px; }
.o_kanban_view.o_action article.o_kanban_record[data-pro-int="loading"] {
    visibility: hidden;
}
.o_pro_int_card {
    --pi-surface-1: #fcfcfb;
    --pi-surface-2: #ffffff;
    --pi-primary: #1e1e1d;
    --pi-secondary: #5f5e5a;
    --pi-muted: #898781;
    --pi-border-strong: rgba(31, 30, 29, 0.3);
    --pi-accent-border: #86b6ef; --pi-accent-bg: #cde2fb; --pi-accent-text: #184f95;
    --pi-success-border: #73cb6d; --pi-success-bg: #caeac7; --pi-success-text: #006300;
    --pi-danger-border: #f09595; --pi-danger-bg: #fad6d6; --pi-danger-text: #8e2626;
    --pi-warning-text: #734500;
    background: var(--pi-surface-2);
    border: 0.5px solid var(--pi-border-strong);
    border-radius: 12px;
    padding: 10px;
    width: 100%;
    box-sizing: border-box;
    color: var(--pi-primary);
    cursor: pointer;
}
.o_pro_int_card .pi_head { display: flex; align-items: center; gap: 6px; min-height: 26px; }
.o_pro_int_card .pi_icon { font-size: 18px; color: var(--pi-muted); }
.o_pro_int_card .pi_name { font-weight: 500; font-size: 16px; }
.o_pro_int_card .pi_badge {
    margin-left: auto; font-size: 12px; padding: 3px 10px; border-radius: 12px;
    border: 0.5px solid var(--pi-border-strong); color: var(--pi-secondary);
}
.o_pro_int_card .pi_route {
    display: flex; align-items: center; gap: 8px; margin: 10px 0;
    background: var(--pi-surface-1); border-radius: 8px; padding: 8px 10px;
}
.o_pro_int_card .pi_loc { flex: 1; min-width: 0; }
.o_pro_int_card .pi_lbl { margin: 0; font-size: 11px; color: var(--pi-muted); }
.o_pro_int_card .pi_val { margin: 0; font-size: 14px; font-weight: 500; overflow-wrap: break-word; }
.o_pro_int_card .pi_date { margin: 0; font-size: 11px; color: var(--pi-secondary); }
.o_pro_int_card .pi_arrow { font-size: 18px; color: var(--pi-secondary); }
.o_pro_int_card .pi_foot {
    display: flex; align-items: center; justify-content: space-between;
    font-size: 13px; color: var(--pi-secondary); min-height: 20px;
}
.o_pro_int_card .pi_foot i { font-size: 16px; margin-right: 4px; }

.o_pro_int_card.pi_assigned { border: 2px solid var(--pi-accent-border); }
.o_pro_int_card.pi_assigned .pi_badge { background: var(--pi-accent-text); color: var(--pi-surface-2); border: 0; font-weight: 500; }
.o_pro_int_card.pi_assigned .pi_name { font-weight: 500; }
.o_pro_int_card.pi_assigned .pi_route { background: var(--pi-accent-bg); }
.o_pro_int_card.pi_assigned .pi_lbl { color: var(--pi-secondary); }

.o_pro_int_card.pi_done { border: 1px solid var(--pi-success-border); }
.o_pro_int_card.pi_done .pi_name { color: var(--pi-secondary); }
.o_pro_int_card.pi_done .pi_badge { background: var(--pi-success-bg); color: var(--pi-success-text); border: 0; font-weight: 500; }
.o_pro_int_card.pi_done .pi_route { background: var(--pi-success-bg); }
.o_pro_int_card.pi_done .pi_lbl { color: var(--pi-secondary); }
.o_pro_int_card.pi_done .pi_val { font-weight: 400; }
.o_pro_int_card.pi_done .pi_arrow { color: var(--pi-success-text); }

.o_pro_int_card.pi_cancel { border: 1px solid var(--pi-danger-border); }
.o_pro_int_card.pi_cancel .pi_name { text-decoration: line-through; color: var(--pi-secondary); }
.o_pro_int_card.pi_cancel .pi_badge { background: var(--pi-danger-bg); color: var(--pi-danger-text); border: 0; font-weight: 500; }
.o_pro_int_card.pi_cancel .pi_route { background: var(--pi-danger-bg); }
.o_pro_int_card.pi_cancel .pi_lbl { color: var(--pi-secondary); }

/* Lista ukryta od pierwszego renderu, dop\u00f3ki skrypt nie ustawi data-pager-ready */
.o_field_x2many:not([data-pager-ready]) .o_list_renderer,
.o_list_view.o_action:not([data-pager-ready]) .o_list_renderer {
    visibility: hidden !important;
}

/* Sam pager te\u017c ukryty (opacity, nie visibility - input musi m\u00f3c dosta\u0107 focus) */
.o_field_x2many:not([data-pager-ready]) .o_pager,
.o_list_view.o_action:not([data-pager-ready]) .o_cp_pager .o_pager {
    opacity: 0 !important;
    pointer-events: none !important;
}

/* Podczas automatycznego ustawiania domy\u015blnego filtra menu nie miga na ekranie */
body.o_pro_fav_applying .o-dropdown--menu {
    opacity: 0 !important;
    pointer-events: none !important;
}

.o_form_sheet_bg {
    flex: 1 1 auto !important;
    max-width: none !important;
    width: auto !important;
    margin-right: 0 !important;
}

.modal .o_field_sml_x2_many th[data-name="result_package_id"],
.modal .o_field_sml_x2_many td[name="result_package_id"],
.modal .o_field_sml_x2_many th[data-name="removal_date"],
.modal .o_field_sml_x2_many td[name="removal_date"],
.modal .o_field_sml_x2_many th[data-name="owner_id"],
.modal .o_field_sml_x2_many td[name="owner_id"] {
    display: none !important;
}

/* Okno "Szczeg\u00f3\u0142owe operacje": kolumny same dopasowuj\u0105 szeroko\u015b\u0107 do tre\u015bci
   (np. pe\u0142ne "Skompletuj z"), a nie s\u0105 ucinane z wielokropkiem, gdy jest miejsce */
.modal .o_field_sml_x2_many table.o_list_table {
    table-layout: auto !important;
}
.modal .o_field_sml_x2_many th[data-name] {
    width: auto !important;
    max-width: none !important;
}
.modal .o_field_sml_x2_many th[data-name="quant_id"] { min-width: 200px !important; }
.modal .o_field_sml_x2_many th[data-name="location_dest_id"] { min-width: 120px !important; }
.modal .o_field_sml_x2_many th[data-name="quantity"] { min-width: 90px !important; }
.modal .o_field_sml_x2_many td.o_data_cell {
    white-space: nowrap;
}
/* "Skompletuj z" / "Przechowuj w": bez ucinania; gdy naprawd\u0119 brakuje miejsca, tekst zawija si\u0119 zamiast znika\u0107 */
.modal .o_field_sml_x2_many td[name="quant_id"],
.modal .o_field_sml_x2_many td[name="location_dest_id"] {
    white-space: normal;
    overflow-wrap: anywhere;
}
.modal .o_field_sml_x2_many td .text-truncate {
    overflow: visible !important;
    text-overflow: clip !important;
    white-space: inherit !important;
    width: auto !important;
    max-width: none !important;
    display: inline !important;
}

/* Okno "Szczeg\u00f3\u0142owe operacje": kolumna z koszem poszerzona o przycisk Max */
.modal .o_field_sml_x2_many th.o_list_actions_header {
    width: 1% !important;
    min-width: 90px !important;
    white-space: nowrap;
}
.modal .o_field_sml_x2_many td.o_list_record_remove,
div[name="move_ids"].o_field_stock_move_one2many td.o_list_record_remove {
    white-space: nowrap;
    vertical-align: middle;
}
.modal .o_field_sml_x2_many td.o_list_record_remove button.fa {
    vertical-align: middle;
}
.o_pro_max_btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    height: 24px;
    min-width: 48px;
    margin: 0 8px 0 0;
    padding: 0 8px;
    font-size: 0.75rem;
    font-weight: 600;
    line-height: 1;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: #212529;
    background-color: #dee2e6;
    border: 1px solid #dee2e6;
    border-radius: 0.25rem;
    cursor: pointer;
    user-select: none;
    vertical-align: middle;
}
.o_pro_max_btn:hover {
    background-color: #ced4da;
    border-color: #ced4da;
}
.o_pro_max_btn:active {
    background-color: #d1cbd1;
}
.o_pro_max_btn.o_pro_busy {
    opacity: 0.5;
    pointer-events: none;
}

/* Navbar: ukryte elementy */
.o_main_navbar [data-menu-xmlid="stock.stock_picking_type_menu"],
.o_navbar [data-menu-xmlid="gant_view_perp.menu_gantt_in_stock"],
.o_navbar a[href$="/odoo/action-769"],
.o_main_navbar [data-menu-xmlid="gant_view_perp.menu_gantt_in_stock"],
.o_main_navbar a[href$="/odoo/action-769"],
.o_main_navbar .o_perp_edition_badge,
.o_main_navbar .o_perp_widgets_systray,
.o_main_navbar .o_mail_client_systray,
.o_main_navbar .o-mail-DiscussSystray-class,
.o_main_navbar .o_menu_systray button:has(> .fa-clock-o),
.o_main_navbar .o_switch_company_menu,
.o_app_menu_sidebar [data-menu-xmlid="gant_view_perp.menu_gantt_in_stock"],
.o_app_menu_sidebar a[href$="/odoo/action-769"],
.o_app_menu_sidebar .o_sidebar_topbar > small {
    display: none !important;
}
.o_app_menu_sidebar .o_sidebar_close {
    margin-left: auto;
}

/* Menu mobilne: nag\u0142\u00f3wek (ikona + nazwa aplikacji) jest sticky, krzy\u017cyk zamykaj\u0105cy po prawej (dodawany skryptem).
   Wysoko\u015b\u0107 nag\u0142\u00f3wka 64px = 16px + 32px (ikona) + 16px, wi\u0119c odst\u0119p z g\u00f3ry i z do\u0142u jest r\u00f3wny */
.o_app_menu_sidebar .o_sidebar_topbar {
    display: none !important;
}
.o_app_menu_sidebar div:has(> img.o_app_icon) {
    position: sticky !important;
    top: 0;
    z-index: 3;
    display: flex !important;
    align-items: center;
    box-sizing: border-box;
    min-height: 64px;
    margin: 0 !important;
    padding: 16px !important;
    background-color: var(--bs-body-bg, #fff);
    border-bottom: var(--border-width, 1px) var(--border-style, solid) var(--border-color, #dee2e6);
}
.o_app_menu_sidebar .o_pro_sidebar_close {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 40px;
    height: 40px;
    margin: 0 -8px 0 auto !important;
    padding: 0 !important;
    font-size: 1.25rem !important;
    color: inherit;
    background: transparent !important;
    border: 0 !important;
}

/* Menu mobilne: pozycje najwy\u017cszego poziomu (Przegl\u0105d, Skaner...) wygl\u0105daj\u0105 jak nag\u0142\u00f3wki kategorii */
.o_app_menu_sidebar .o_burger_menu_content > ul > li[data-menu-xmlid] {
    padding: 16px !important;
    font-weight: bolder !important;
    border-top: var(--border-width, 1px) var(--border-style, solid) var(--border-color, #dee2e6) !important;
}

/* Menu mobilne: g\u0142\u00f3wna lista bez w\u0142asnego paddingu, kategorie najwy\u017cszego poziomu 16px g\u00f3ra/d\u00f3\u0142 */
.o_app_menu_sidebar .o_burger_menu_content > ul {
    padding-top: 0 !important;
    padding-bottom: 0 !important;
}
.o_app_menu_sidebar .o_burger_menu_content > ul > li > div.o_pro_cat {
    padding-top: 16px !important;
    padding-bottom: 16px !important;
}

/* Menu mobilne: zwijalne kategorie (stan zapami\u0119tywany), chevron tylko przy zwijalnych */
.o_app_menu_sidebar .o_pro_cat {
    cursor: pointer;
    user-select: none;
}
.o_app_menu_sidebar .o_pro_cat::after {
    content: "";
    float: right;
    box-sizing: border-box;
    width: 0.5em;
    height: 0.5em;
    margin: 0.3em 0.25em 0 0;
    border-right: 2px solid currentColor;
    border-bottom: 2px solid currentColor;
    opacity: 0.6;
    transform: rotate(45deg);
    transition: transform 0.15s ease;
}
.o_app_menu_sidebar .o_pro_cat.o_pro_cat_collapsed::after {
    transform: rotate(-45deg);
}
.o_app_menu_sidebar .o_pro_cat.o_pro_cat_collapsed + ul {
    display: none !important;
}

/* Asystent PERP (przycisk w navbarze) - ukryty wsz\u0119dzie */
.o_perp_assistant { display: none !important; }

/* Lista stan\u00f3w magazynowych (np. w produkcie): ukryj Opakowanie, Data usuni\u0119cia i W\u0142a\u015bciciela */
.o_inventory_report_list_view th[data-name="owner_id"],
.o_inventory_report_list_view td[name="owner_id"],
.o_inventory_report_list_view th[data-name="package_id"],
.o_inventory_report_list_view td[name="package_id"],
.o_inventory_report_list_view th[data-name="removal_date"],
.o_inventory_report_list_view td[name="removal_date"] {
    display: none !important;
}

/* Mobilny kanban ruch\u00f3w: ikona szczeg\u00f3\u0142\u00f3w zb\u0119dna (okienka zast\u0105pi\u0142a lista Odoo+) */
.o_field_stock_move_one2many article.o_kanban_record a.oe_kanban_action[name="action_show_details"] {
    display: none !important;
}

/* Produkty: po klikni\u0119ciu kafelka formularz produktu jest ukryty, a\u017c skrypt przejdzie do stref magazynowych */
body.o_pro_quant_pending .o_form_view.o_action {
    visibility: hidden !important;
}

/* Przyj\u0119cia: zwarty uk\u0142ad tabeli ruch\u00f3w - produkt zajmuje reszt\u0119 miejsca, reszta kolumn w\u0105ska */
.o_pro_recv_table {
    width: 100% !important;
}
.o_pro_recv_table th[data-name="product_id"] { width: auto !important; }
.o_pro_recv_table th[data-name="product_uom_qty"],
.o_pro_recv_table th[data-name="quantity"] { width: 90px !important; }
.o_pro_recv_table th[data-name="product_uom"] { width: 64px !important; }
.o_pro_recv_table th[data-name="picked"] { width: 76px !important; }
.o_pro_recv_table th[data-name="lot_ids"] { width: 0 !important; padding: 0 !important; }
.o_pro_recv_table td[name="lot_ids"] { display: none !important; }
.o_pro_recv_table th[data-name="lot_ids"] { display: none !important; }
.o_pro_recv_table th.o_pro_recv_th[data-pro-col="lot"] { width: 120px !important; }
.o_pro_recv_table th.o_pro_recv_th[data-pro-col="exp"] { width: 96px !important; }
.o_pro_recv_table th.o_pro_recv_th[data-pro-col="loc"] { width: 100px !important; }
.o_pro_recv_table th.o_pro_recv_th[data-pro-col="qty"] { width: 84px !important; }
.o_pro_recv_table td.o_pro_recv_td[data-pro-col="qty"],
.o_pro_recv_table th.o_pro_recv_th[data-pro-col="qty"] { text-align: right; }
.o_pro_recv_table th.o_list_button { width: 96px !important; }
/* przycisk "Szczeg\u00f3\u0142y" wy\u015brodkowany w kolumnie (poziomo i pionowo) */
.o_pro_recv_table th.o_list_button,
.o_pro_recv_table td.o_list_button {
    text-align: center !important;
    vertical-align: middle !important;
}
.o_pro_recv_table td.o_list_button > div,
.o_pro_recv_table td.o_list_button button {
    display: inline-block;
    margin: 0 auto;
}

/* Przyj\u0119cia: dodatkowe kolumny (partia, data wa\u017cno\u015bci, miejsce) w tabeli ruch\u00f3w */
.o_pro_recv_td {
    vertical-align: middle;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.o_pro_recv_td > div {
    overflow: hidden;
    text-overflow: ellipsis;
}

/* Wydania / wewn\u0119trzne: wiersz sum (Popyt, Ilo\u015b\u0107) w stopce tabeli ruch\u00f3w */
.o_pro_totals_row td {
    font-weight: 600;
    white-space: nowrap;
    vertical-align: middle;
    border-top: 2px solid #dee2e6;
}
.o_pro_totals_row td.o_pro_total_num {
    text-align: right;
}

/* Okno "Pozycja przesuni\u0119cia" (stock.move.line): uk\u0142ad przycisk\u00f3w w stopce */
.modal-content:has(.o_field_widget[name="result_package_id"]) .modal-footer {
    justify-content: flex-start !important;
}
.modal-content:has(.o_field_widget[name="result_package_id"]) .modal-footer .o_form_button_save_new {
    display: none !important;
}
.modal-content:has(.o_field_widget[name="result_package_id"]) .modal-footer .o_form_button_save {
    order: 1;
}
.modal-content:has(.o_field_widget[name="result_package_id"]) .modal-footer .o_form_button_cancel {
    order: 2;
}
.modal-content:has(.o_field_widget[name="result_package_id"]) .modal-footer .o_btn_remove {
    order: 3;
    flex: 0 0 100%;
    width: 100%;
    margin-left: 0 !important;
    margin-top: 5px;
}

/* Wyszukiwarka w Przyj\u0119ciach: opcja "Szukaj Produkt" na samej g\u00f3rze podpowiedzi */
.o_searchview_autocomplete:has([data-pro-first]) {
    display: flex !important;
    flex-direction: column;
}
.o_searchview_autocomplete > [data-pro-first] {
    order: -1;
}
/* Dop\u00f3ki u\u017cytkownik nie nawiguje strza\u0142kami/mysz\u0105: pod\u015bwietlony jest "Produkt", nie domy\u015blny pierwszy element Odoo */
body:not(.o_pro_search_nav) .o_searchview_autocomplete:has([data-pro-first]) .o-navigable.focus:not([data-pro-first]) {
    background-color: transparent !important;
    color: inherit !important;
}
body:not(.o_pro_search_nav) .o_searchview_autocomplete > [data-pro-first] {
    background-color: var(--dropdown-link-hover-bg, rgba(0, 0, 0, 0.08)) !important;
}

/* Lista stan\u00f3w magazynowych: przyciski akcji (Historia, Uzupe\u0142nianie zapas\u00f3w) w jednej linii */
.o_inventory_report_list_view td.o_list_button > div {
    flex-wrap: nowrap !important;
    white-space: nowrap !important;
}
.o_inventory_report_list_view td.o_list_button .btn {
    white-space: nowrap !important;
    flex: 0 0 auto;
}

/* Lista stan\u00f3w magazynowych: ka\u017cda kolumna tak szeroka, by ca\u0142y tekst si\u0119 mie\u015bci\u0142 */
.o_inventory_report_list_view table.o_list_table {
    table-layout: auto !important;
    width: 100% !important;
}
.o_inventory_report_list_view th[data-name],
.o_inventory_report_list_view th.o_list_button {
    width: auto !important;
    min-width: 0 !important;
    max-width: none !important;
}
.o_inventory_report_list_view td.o_data_cell,
.o_inventory_report_list_view th[data-name] {
    white-space: nowrap !important;
}
.o_inventory_report_list_view .text-truncate,
.o_inventory_report_list_view td .o_many2one > a,
.o_inventory_report_list_view th .d-block {
    overflow: visible !important;
    text-overflow: clip !important;
    white-space: nowrap !important;
    width: auto !important;
    max-width: none !important;
}

/* Tabela w modalu zawsze na pe\u0142n\u0105 szeroko\u015b\u0107 (bez wolnej przestrzeni po prawej) */
.modal .o_field_sml_x2_many table.o_list_table {
    width: 100% !important;
}

.o_pro_hidden {
    display: none !important;
}

/* Przegl\u0105d zasob\u00f3w: licznik "1-32 / 32" nie ma sensu po ukryciu kafelk\u00f3w */
.o_stock_dashboard_kanban_view .o_cp_pager {
    display: none !important;
}

/* Przegl\u0105d zasob\u00f3w: kafelki domy\u015blnie ukryte, odkrywa je skrypt atrybutem data-pro-show
   (atrybut prze\u017cywa re-render OWL, w przeciwie\u0144stwie do dodanej klasy) */
.o_stock_dashboard_kanban_view article.o_kanban_record:not([data-pro-show]) {
    display: none !important;
}

/* Przegl\u0105d zasob\u00f3w: puste kafelki-wype\u0142niacze (ghost) te\u017c ukryte */
.o_stock_dashboard_kanban_view .o_kanban_record.o_kanban_ghost {
    display: none !important;
}

/* wydania wewn\u0119trzne: bez przycisku "Umie\u015b\u0107 w Paczce" */
button[name="action_put_in_pack"][data-pro-pack="hide"],
button[name="action_put_in_pack"][data-pro-pack="pending"] { display: none !important; }

/* Okno "Szczeg\u00f3\u0142owe operacje": checkbox "Skompletowano" */
/* Okno "Szczeg\u00f3\u0142owe operacje": przycisk poprzedniej lokalizacji (styl btn-secondary), kosz w czerwonej ramce */
.o_pro_prev_btn {
    --btn-color: #212529;
    --btn-bg: #dee2e6;
    --btn-border-color: #c4c9ce;
    --btn-hover-color: #000000;
    --btn-hover-bg: #ced4da;
    --btn-hover-border-color: #b6bcc2;
    --btn-active-bg: #d1cbd1;
    --btn-active-border-color: #35142c;
    display: inline-flex;
    align-items: center;
    box-sizing: border-box;
    height: 24px;
    margin: 0 6px 0 0;
    padding: 0 0.5rem;
    font-size: 0.75rem;
    font-weight: 500;
    line-height: 1;
    white-space: nowrap;
    color: var(--btn-color);
    background-color: var(--btn-bg);
    border: 1px solid var(--btn-border-color);
    border-radius: 0.25rem;
    cursor: pointer;
    user-select: none;
    vertical-align: middle;
    transition: color 0.15s ease-in-out, background-color 0.15s ease-in-out, border-color 0.15s ease-in-out;
}
.o_pro_prev_btn:hover {
    color: var(--btn-hover-color);
    background-color: var(--btn-hover-bg);
    border-color: var(--btn-hover-border-color);
}
.o_pro_prev_btn:active {
    background-color: var(--btn-active-bg);
    border-color: var(--btn-active-border-color);
}
.o_pro_prev_btn > i {
    margin: 0 !important;
}
.o_pro_prev_btn > span {
    margin-left: 0.45rem !important;
}
.o_pro_prev_btn > span:empty {
    display: none;
}
.o_pro_prev_btn.o_pro_busy {
    opacity: 0.5;
    pointer-events: none;
}
.modal .o_field_sml_x2_many td.o_list_record_remove button[name="delete"],
div[name="move_ids"].o_field_stock_move_one2many td.o_list_record_remove button[name="delete"] {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    width: 28px;
    height: 24px;
    padding: 0;
    font-size: 0.8125rem;
    color: #dc3545;
    background-color: transparent;
    border: 1px solid #dc3545;
    border-radius: 0.25rem;
    vertical-align: middle;
    transition: color 0.15s ease-in-out, background-color 0.15s ease-in-out;
}
.modal .o_field_sml_x2_many td.o_list_record_remove button[name="delete"]:hover,
div[name="move_ids"].o_field_stock_move_one2many td.o_list_record_remove button[name="delete"]:hover {
    color: #fff;
    background-color: #dc3545;
}
/* Tabela ruch\u00f3w: kolumna kosza zwarta i wy\u015brodkowana, bez poziomego scrolla */
div[name="move_ids"].o_field_stock_move_one2many th.o_list_actions_header {
    width: 44px !important;
    min-width: 44px !important;
    max-width: 44px !important;
    padding-left: 0 !important;
    padding-right: 0 !important;
    text-align: center;
}
div[name="move_ids"].o_field_stock_move_one2many td.o_list_record_remove {
    position: static !important;
    width: 44px !important;
    padding: 0 !important;
    text-align: center !important;
    vertical-align: middle !important;
}
div[name="move_ids"].o_field_stock_move_one2many td.o_list_record_remove button[name="delete"] {
    margin: 0 auto;
}
/* W\u0105skie okno: tabela ma minimaln\u0105 szeroko\u015b\u0107 (kolumna produktu zawsze zostaje czytelna), a nadmiar
   przewija si\u0119 poziomo w kontenerze zamiast \u015bciska\u0107 nazw\u0119 surowca do zera */
div[name="move_ids"] .o_list_renderer:has(.o_pro_recv_table) {
    overflow-x: auto !important;
}
div[name="move_ids"].o_field_stock_move_one2many table.o_list_table:not(.o_pro_recv_table):has(th[data-name="lot_ids"]) {
    min-width: 1240px;
}
div[name="move_ids"].o_field_stock_move_one2many table.o_list_table.o_pro_recv_table {
    min-width: 960px;
}
/* przyj\u0119cia: kolumna akcji mie\u015bci kosz i k\u0142\u00f3dk\u0119 obok siebie (inaczej wystaj\u0105 i wywo\u0142uj\u0105 poziomy scroll) */
div[name="move_ids"].o_field_stock_move_one2many table.o_pro_recv_table th.o_list_actions_header,
div[name="move_ids"].o_field_stock_move_one2many table.o_pro_recv_table td.o_list_record_remove {
    width: 84px !important;
    min-width: 84px !important;
    max-width: 84px !important;
    white-space: nowrap;
}
/* Wydania / wewn\u0119trzne: Odoo potrafi wyliczy\u0107 inline szeroko\u015bci kolumn na kilka tysi\u0119cy px
   (np. gdy tabela by\u0142a liczona w ukrytej zak\u0142adce), przez co kosz wystaje poza praw\u0105 kraw\u0119d\u017a.
   Nadpisujemy je: w\u0105skie kolumny maj\u0105 sta\u0142\u0105 szeroko\u015b\u0107, produkt i partie dziel\u0105 reszt\u0119 miejsca. */
div[name="move_ids"].o_field_stock_move_one2many table.o_list_table:not(.o_pro_recv_table) {
    width: 100% !important;
}
div[name="move_ids"].o_field_stock_move_one2many table.o_list_table:not(.o_pro_recv_table) th[data-name="product_id"] { width: auto !important; }
div[name="move_ids"].o_field_stock_move_one2many table.o_list_table:not(.o_pro_recv_table) th[data-name="forecast_availability"] { width: 120px !important; }
div[name="move_ids"].o_field_stock_move_one2many table.o_list_table:not(.o_pro_recv_table) th[data-name="product_uom_qty"],
div[name="move_ids"].o_field_stock_move_one2many table.o_list_table:not(.o_pro_recv_table) th[data-name="quantity"] { width: 90px !important; }
div[name="move_ids"].o_field_stock_move_one2many table.o_list_table:not(.o_pro_recv_table) th[data-name="product_uom"] { width: 80px !important; }
div[name="move_ids"].o_field_stock_move_one2many table.o_list_table:not(.o_pro_recv_table) th[data-name="picked"] { width: 130px !important; }
div[name="move_ids"].o_field_stock_move_one2many table.o_list_table:not(.o_pro_recv_table) th[data-name="lot_ids"] { width: 260px !important; }
div[name="move_ids"].o_field_stock_move_one2many table.o_list_table:not(.o_pro_recv_table) th.o_list_button { width: 100px !important; }
/* Tabela ruch\u00f3w: nag\u0142\u00f3wek "Numery seryjne" sortowalny po klikni\u0119ciu (lokalizacja - partia) */
div[name="move_ids"] th.o_pro_lot_sortable {
    cursor: pointer !important;
    user-select: none;
}
div[name="move_ids"] th.o_pro_lot_sortable .o_list_sortable_icon {
    display: none !important;
}
div[name="move_ids"] th.o_pro_lot_sortable .o_pro_lot_sort_icon {
    flex: 0 0 auto;
    opacity: 0;
}
div[name="move_ids"] th.o_pro_lot_sortable:hover .o_pro_lot_sort_icon,
div[name="move_ids"] th.o_pro_lot_sortable .o_pro_lot_sort_icon.o_pro_active {
    opacity: 1;
}
/* Okno "Szczeg\u00f3\u0142owe operacje": link do produktu klikalny tylko na szeroko\u015b\u0107 nazwy (nie na ca\u0142\u0105 szeroko\u015b\u0107 pola) */
.modal-content:has(div[name="move_line_ids"]) div[name="product_id"] a.o_form_uri {
    width: auto !important;
    max-width: 100%;
}
/* Okno "Dodaj pozycj\u0119": dodatkowa kolumna z dat\u0105 wa\u017cno\u015bci partii */
.o_select_create_dialog_content .o_pro_exp_th,
.o_select_create_dialog_content .o_pro_exp_td {
    white-space: nowrap;
}
/* Okno "Dodaj pozycj\u0119" (stany magazynowe): ukryte kolumny Opakowanie i W\u0142a\u015bciciel */
.o_select_create_dialog_content:has(th[data-name="available_quantity"]) th[data-name="package_id"],
.o_select_create_dialog_content:has(th[data-name="available_quantity"]) td[name="package_id"],
.o_select_create_dialog_content:has(th[data-name="available_quantity"]) th[data-name="owner_id"],
.o_select_create_dialog_content:has(th[data-name="available_quantity"]) td[name="owner_id"] {
    display: none !important;
}
.o_select_create_dialog_content th.o_pro_exp_th {
    cursor: pointer;
    user-select: none;
}
.o_select_create_dialog_content th.o_pro_exp_th .o_pro_exp_sort_icon {
    opacity: 0;
}
.o_select_create_dialog_content th.o_pro_exp_th:hover .o_pro_exp_sort_icon,
.o_select_create_dialog_content th.o_pro_exp_th .o_pro_exp_sort_icon.o_pro_active {
    opacity: 1;
}
.o_select_create_dialog_content th.o_pro_exp_th {
    width: 110px !important;
}
.o_pro_tip {
    position: fixed;
    z-index: 2000;
    max-width: 380px;
    padding: 8px 10px;
    border-radius: 0.375rem;
    background-color: #212529;
    color: #fff;
    font-size: 0.75rem;
    line-height: 1.4;
    user-select: text;
    cursor: text;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.25);
}
.o_pro_tip_head { font-weight: 600; }
.o_pro_tip table { border-collapse: collapse; margin-top: 4px; }
.o_pro_tip th { font-weight: 500; color: #adb5bd; text-align: left; padding: 1px 12px 1px 0; }
.o_pro_tip td { padding: 1px 12px 1px 0; white-space: nowrap; }
.o_pro_tip .o_pro_tip_num { text-align: right; padding-right: 0; }

.o_pro_dialog_picked {
    grid-column: 1 / -1;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 0.75rem;
    padding: 0.5rem 0;
    user-select: none;
}
.o_pro_dialog_picked input {
    width: 1.75rem;
    height: 1.75rem;
    margin: 0;
    cursor: pointer;
}
.o_pro_dialog_picked.o_pro_busy {
    opacity: 0.5;
    pointer-events: none;
}

/* Formularz transferu: zwini\u0119ta grupa "Szczeg\u00f3\u0142y" znika od pierwszego renderu (bez migni\u0119cia),
   odkrywana atrybutem data-pro-open ustawianym przez chevron w nag\u0142\u00f3wku. */
.o_form_sheet > .o_group:has([name="picking_type_id"]):not([data-pro-open]) {
    display: none !important;
}
.o_form_sheet > .o_group:has([name="picking_type_id"]) ~ div[name="picking_properties"]:not([data-pro-open]) {
    display: none !important;
}

/* Nag\u0142\u00f3wek transferu: chevron w linii z numerem, podgl\u0105d trasy pod numerem (tylko odczyt) */
.oe_title h1:has(> .o_pro_toggle) {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 1.5rem;
    line-height: 1.2;
}
/* numer dokumentu nie rozpycha nag\u0142\u00f3wka - zajmuje tyle miejsca, ile potrzebuje */
.oe_title h1:has(> .o_pro_toggle) .o_field_widget {
    width: auto !important;
    flex: 0 1 auto;
    min-width: 0;
    font-size: inherit;
}
.oe_title h1:has(> .o_pro_toggle) .o_field_widget input {
    font-size: inherit;
    width: auto;
}
.o_pro_toggle {
    flex: 0 0 auto;
    margin-left: auto; /* telefon: strza\u0142ka przy prawej kraw\u0119dzi */
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    padding: 0;
    color: var(--bs-body-color, #212529);
    background-color: var(--bs-white, #fff);
    border: 1px solid var(--bs-border-color, #d8dadd);
    border-radius: var(--border-radius, 0.375rem);
    box-shadow: none;
    cursor: pointer;
    transition: background-color 0.15s ease-in-out, border-color 0.15s ease-in-out;
}
.o_pro_toggle:hover {
    background-color: var(--bs-gray-200, #e9ecef);
}
.o_pro_toggle:focus-visible {
    outline: 0;
    border-color: var(--bs-primary, #714b67);
    box-shadow: 0 0 0 0.15rem rgba(var(--bs-primary-rgb, 113, 75, 103), 0.25);
}
.o_pro_toggle i {
    font-size: 0.75rem;
    transition: transform 0.15s ease-in-out;
}
.o_pro_toggle[data-pro-open] i {
    transform: rotate(180deg);
}
/* komputer: strza\u0142ka tu\u017c przy numerze (ok. 1 cm), a nie na ko\u0144cu wiersza */
@media (min-width: 768px) {
    .o_pro_toggle {
        margin-left: 1cm;
    }
}
.o_pro_route_preview {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    margin: -2px 0 12px 0;
    font-size: 0.875rem;
    color: var(--bs-secondary-color, #6c757d);
}
.o_pro_route_preview > span {
    min-width: 0;
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    padding: 1px 8px;
    border-radius: var(--border-radius, 0.375rem);
    background-color: var(--bs-gray-100, #f8f9fa);
    border: 1px solid var(--bs-border-color, #d8dadd);
    color: var(--bs-body-color, #212529);
    line-height: 1.5;
}
.o_pro_route_preview > span:empty {
    display: none;
}
.o_pro_route_arrow {
    font-size: 0.8125rem;
    color: var(--bs-secondary-color, #6c757d);
}

/* ===== Mobilna lista surowc\u00f3w (wydania / wewn\u0119trzne): klik w surowiec rozwija sekcj\u0119 edycji partii ===== */
/* natywne kafle ukryte od pierwszego renderu (bez migni\u0119cia); wracaj\u0105 tylko gdy lista nie dzia\u0142a (np. przyj\u0119cia) */
div[name="move_ids"]:not(.o_pro_ml_off) .o_kanban_mobile article.o_kanban_record,
div[name="move_ids"]:not(.o_pro_ml_off) .o_kanban_mobile .o_kanban_record.o_kanban_ghost {
    display: none !important;
}
/* lista nie mo\u017ce rozpycha\u0107 formularza: rodzice mog\u0105 si\u0119 zw\u0119\u017ca\u0107, a sama lista nie wyjdzie poza ekran */
div[name="move_ids"], div[name="move_ids"] > .o_kanban_view { min-width: 0; max-width: 100%; }
.o_notebook:has(.o_pro_ml), .o_notebook:has(.o_pro_ml) > .o_notebook_content,
.o_notebook:has(.o_pro_ml) .tab-pane { min-width: 0; max-width: 100%; }
.o_pro_ml {
    /* dok\u0142adny margines 16px z lewej i prawej dopasowuje skrypt (mlFit) - to tylko bezpieczna warto\u015b\u0107 startowa */
    box-sizing: border-box; min-width: 0; margin: 0 0 8px 0;
    width: min(100%, calc(100vw - 32px)); max-width: 100%;
}
.o_pro_ml_item { max-width: 100%; }
.o_pro_ml_skel { height: 56px; border-radius: 12px; margin-bottom: 8px; background: #e9ecef; animation: o_pro_ml_pulse 1.1s ease-in-out infinite; }
@keyframes o_pro_ml_pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.45; } }
.o_pro_ml_bar {
    display: flex; justify-content: flex-end; align-items: center;
    padding: 0 2px 8px; font-size: 12px; color: #6c757d;
}
.o_pro_ml_err {
    margin: 0 0 8px; padding: 8px 10px; border-radius: 8px; font-size: 13px;
    color: #842029; background: #f8d7da; border: 1px solid #f5c2c7;
}
.o_pro_ml_item {
    background: #fff; border: 1px solid #dee2e6; border-radius: 12px;
    margin-bottom: 8px; overflow: hidden;
}
.o_pro_ml_item.open { border-color: var(--bs-primary, #714b67); }
.o_pro_ml_hd {
    display: flex; align-items: center; gap: 10px; padding: 10px 12px;
    cursor: pointer; user-select: none; -webkit-tap-highlight-color: transparent;
}
.o_pro_ml_dot { width: 10px; height: 10px; border-radius: 50%; flex: none; }
.o_pro_ml_nm { flex: 1 1 0; min-width: 0; padding-right: 4px; }
.o_pro_ml_nm b { display: block; font-weight: 600; font-size: 14px; line-height: 1.25; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
.o_pro_ml_nm small { font-size: 11px; color: #6c757d; }
.o_pro_ml_q { flex: none; text-align: right; font-size: 13px; white-space: nowrap; }
.o_pro_ml_q small { display: block; font-size: 11px; color: #6c757d; }
.o_pro_ml_chk {
    display: flex; align-items: center; justify-content: center;
    padding: 8px; margin: -8px -4px -8px 0; cursor: pointer;
}
.o_pro_ml_chk input { width: 22px; height: 22px; margin: 0; flex: none; }
.o_pro_ml_hd > i { color: #6c757d; flex: none; }
.o_pro_ml_bd { border-top: 1px solid #dee2e6; padding: 10px 12px; background: #f8f9fa; }
.o_pro_ml_ln {
    background: #fff; border: 1px solid #dee2e6; border-radius: 8px;
    padding: 10px; margin-bottom: 8px;
}
.o_pro_ml_grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 8px; margin-top: 8px; }
.o_pro_ml_f label { display: block; font-size: 11px; color: #6c757d; margin: 0 0 2px; }
.o_pro_ml_v { font-size: 13px; min-height: 20px; overflow-wrap: anywhere; }
.o_pro_ml_v.mut { color: #adb5bd; }
.o_pro_ml_lot { font-size: 13px; font-weight: 600; word-break: break-all; }
.o_pro_ml_in {
    width: 100%; min-width: 0; min-height: 44px; padding: 4px 10px;
    font-size: 16px; color: #212529; background: #fff;
    border: 1px solid #ced4da; border-radius: 6px;
}
.o_pro_ml_in:focus { outline: 2px solid var(--bs-primary, #714b67); outline-offset: -1px; }
.o_pro_ml_row { display: flex; gap: 6px; align-items: center; }
.o_pro_ml_row .o_pro_ml_in { flex: 1; }
.o_pro_ml_btn {
    flex: none; min-height: 38px; padding: 4px 10px; font-size: 12px; font-weight: 600;
    color: var(--bs-primary, #714b67); background: #fff;
    border: 1px solid #ced4da; border-radius: 6px; cursor: pointer;
}
.o_pro_ml_btn:active { background: #e9ecef; }
.o_pro_ml_mut {
    margin-top: 6px; font-size: 11px; color: #6c757d;
    display: flex; justify-content: space-between; gap: 8px;
}
.o_pro_ml_del { color: #dc3545; text-decoration: none; padding: 4px 0 4px 12px; }
.o_pro_ml_add {
    width: 100%; min-height: 40px; font-size: 13px; color: #212529; background: #fff;
    border: 1px dashed #adb5bd; border-radius: 8px; cursor: pointer;
}
.o_pro_ml_where { margin: 0 0 8px; font-size: 12px; color: #495057; }
.o_pro_ml_where_hd { padding: 4px 0; font-weight: 600; display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
.o_pro_ml_where_tbl .pl.wh { --k: #198754; --kbg: #e8f5ee; }
.o_pro_ml_where_tbl .pl.naw { --k: #e67700; --kbg: #fff3e0; }
.o_pro_ml_where_tbl .pl.baz { --k: #0d6efd; --kbg: #e7f0ff; }
.o_pro_ml_where_tbl .pl.cust { --k: #6f42c1; --kbg: #f1ebfa; }
.o_pro_ml_where_tbl .pl.qt { --k: #dc3545; --kbg: #fdecee; }
.o_pro_ml_where_tbl .pl.ot { --k: #6c757d; --kbg: #f1f3f5; }
/* jedna siatka dla ca\u0142ej tabeli: kolumna Miejsce zajmuje tylko tyle, ile trzeba, Partia dostaje reszt\u0119 i zawija d\u0142ugie nazwy */
.o_pro_ml_where_tbl { display: grid; grid-template-columns: max-content minmax(0, 1fr) max-content max-content; column-gap: 8px; }
.o_pro_ml_where_tbl > span { min-width: 0; padding: 3px 0; border-top: 1px solid #e9ecef; }
.o_pro_ml_where_tbl > .th { color: #6c757d; font-size: 11px; border-top: 0; padding-top: 0; }
.o_pro_ml_where_tbl .r { text-align: right; }
.o_pro_ml_where_tbl .nw { white-space: nowrap; }
.o_pro_ml_where_tbl .lot { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
.o_pro_ml_where_tbl .pl {
    white-space: nowrap; font-weight: 600; color: var(--k);
    border-left: 3px solid var(--k); padding-left: 6px; background: linear-gradient(90deg, var(--kbg), transparent);
}
.o_pro_ml_where_exp { color: #dc3545; text-decoration: line-through; }
.o_pro_ml_where_more {
    width: 100%; margin-top: 4px; min-height: 34px; font-size: 12px; color: #0d6efd; background: transparent;
    border: 1px solid #dee2e6; border-radius: 8px; cursor: pointer;
}
.o_pro_ml_tot {
    display: flex; justify-content: space-between; padding: 8px 2px 2px;
    font-size: 13px; font-weight: 600;
}
.o_pro_ml_f { min-width: 0; }
.o_pro_ml_f.full { margin-top: 8px; }
.o_pro_ml_f label { font-weight: 600; }
.o_pro_ml_btn { min-height: 44px; }
.o_pro_ml_pk {
    background: #fff; border: 1px solid var(--bs-primary, #714b67); border-radius: 8px;
    padding: 10px; margin-bottom: 8px;
}
.o_pro_ml_pk_hd { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 8px; font-size: 13px; }
.o_pro_ml_pk_hd .o_pro_ml_btn { min-height: 34px; }
.o_pro_ml_pk_list { max-height: 320px; overflow-y: auto; margin: 8px 0; -webkit-overflow-scrolling: touch; }
.o_pro_ml_pk_row {
    display: flex; width: 100%; gap: 10px; align-items: center; text-align: left;
    min-height: 52px; padding: 8px 4px; color: #212529; background: transparent;
    border: 0; border-top: 1px solid #e9ecef;
}
.o_pro_ml_pk_row:active { background: #e9ecef; }
.o_pro_ml_pk_row[hidden] { display: none !important; }
.o_pro_ml_pk_row .l { flex: 1 1 0; min-width: 0; }
.o_pro_ml_pk_row .l b { display: block; font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
.o_pro_ml_pk_row .l small, .o_pro_ml_pk_row .r small { display: block; font-size: 11px; color: #6c757d; overflow-wrap: anywhere; }
.o_pro_ml_pk_row .r { flex: none; text-align: right; font-size: 12px; white-space: nowrap; }
.o_pro_ml_pk_empty { padding: 8px 2px; font-size: 12px; color: #6c757d; }
.o_pro_ml_sel { display: flex; align-items: center; justify-content: space-between; gap: 8px; text-align: left; cursor: pointer; }
.o_pro_ml_sel span { min-width: 0; overflow-wrap: anywhere; }
.o_pro_ml_sel i { color: #6c757d; flex: none; }
.o_pro_ml_pk_row.o_pro_ml_cur { border: 1px solid #ced4da; border-radius: 6px; background: #fff; min-height: 48px; padding: 6px 10px; cursor: pointer; }
.o_pro_ml_pk_row.o_pro_ml_cur[data-act="none"] { cursor: default; }
.o_pro_ml_pk_row.on { background: #f3edf2; }
.o_pro_ml_pk_hd .o_pro_ml_btn.o_pro_ml_x { display: inline-flex; align-items: center; justify-content: center; width: 36px; height: 36px; min-height: 36px; padding: 0; font-size: 16px; line-height: 1; color: #495057; background: #e9ecef; border: 0; border-radius: 50%; }
.o_pro_ml_pk_hd .o_pro_ml_btn.o_pro_ml_x:active { background: #ced4da; }
.o_pro_ml_pk_row.o_pro_ml_cur .r small { display: none; }
/* jednolite zaokr\u0105glenie p\u00f3l (Odoo w formularzu nadpisuje radius input\u00f3w) */
.o_pro_ml .o_pro_ml_in, .o_pro_ml input.o_pro_ml_in, .o_pro_ml select.o_pro_ml_in {
    -webkit-appearance: none; appearance: none; border-radius: 8px !important;
}
.o_pro_ml .o_pro_ml_btn { border-radius: 8px; }
.o_pro_ml .o_pro_ml_btn.o_pro_ml_x { border-radius: 50%; }
.o_pro_ml_pk_row.o_pro_ml_cur { border-radius: 8px; }
/* pasek zak\u0142adek formularza (Operacje / Dodatkowe informacje / Notatka) ukryty, gdy dzia\u0142a mobilna lista */
.o_notebook:has(.o_pro_ml) > .o_notebook_headers { display: none !important; }
/* wyszukiwarka i sortowanie nad list\u0105 surowc\u00f3w */
.o_pro_ml_item[hidden] { display: none !important; }
.o_pro_ml_tools { position: relative; display: flex; gap: 8px; align-items: center; margin: 0 0 8px; }
.o_pro_ml_tools .o_pro_ml_in { flex: 1 1 0; }
.o_pro_ml_sortbtn { flex: none; width: 44px; padding: 0; font-size: 16px; }
.o_pro_ml_sortbtn.on { color: #fff; background: var(--bs-primary, #714b67); border-color: var(--bs-primary, #714b67); }
.o_pro_ml_menu {
    position: absolute; right: 0; top: 100%; z-index: 20; min-width: 220px; margin-top: 4px; padding: 4px;
    background: #fff; border: 1px solid #ced4da; border-radius: 8px; box-shadow: 0 6px 18px rgba(0, 0, 0, 0.15);
}
.o_pro_ml_menu_row {
    display: block; width: 100%; min-height: 44px; padding: 8px 12px; text-align: left; font-size: 14px;
    color: #212529; background: transparent; border: 0; border-radius: 6px;
}
.o_pro_ml_menu_row:active { background: #e9ecef; }
.o_pro_ml_menu_row.on { font-weight: 600; background: #f3edf2; }
/* d\u0142ugie nazwy partii zawijamy, nie mog\u0105 nachodzi\u0107 na ilo\u015b\u0107 */
.o_pro_ml_pk_row .l { overflow: hidden; white-space: normal; }
.o_pro_ml_pk_row .l b, .o_pro_ml_pk_row .l small { white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
/* wiersz partii: siatka (tekst | ilo\u015b\u0107) - opis zawija si\u0119 w swojej kolumnie i nie nachodzi na ilo\u015b\u0107 */
.o_pro_ml_pk_row { display: grid; grid-template-columns: minmax(0, 1fr) auto; column-gap: 10px; align-items: center; }
.o_pro_ml_pk_row .l { min-width: 0; overflow: hidden; text-align: left; white-space: normal; }
.o_pro_ml_pk_row .l b, .o_pro_ml_pk_row .l small { display: block; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
.o_pro_ml_pk_row .r { justify-self: end; max-width: 40vw; min-width: 0; text-align: right; white-space: normal; overflow-wrap: anywhere; word-break: break-word; }
.o_pro_ml_pk_row .r small { white-space: normal; }

/* tylko do odczytu: bez ramki pola */
div.o_pro_ml_pk_row.o_pro_ml_cur { border-color: transparent; background: transparent; padding-left: 0; padding-right: 0; cursor: default; }

.o_pro_ml_pend { opacity: .7; }
.o_pro_ml_pend .o_pro_ml_hd { cursor: default; }
.o_pro_ml_sel.o_pro_ml_flash { border-color: #dc3545; box-shadow: 0 0 0 2px rgba(220, 53, 69, .25); }

.o_pro_ml_acts { display: flex; gap: 8px; align-items: stretch; }
.o_pro_ml_acts .o_pro_ml_add { flex: 1 1 0; width: auto; }
.o_pro_ml_delmv {
    flex: none; width: 44px; min-height: 40px; font-size: 16px; color: #dc3545; background: #fff;
    border: 1px solid #dc3545; border-radius: 8px; cursor: pointer;
}
.o_pro_ml_delmv:active { background: #f8d7da; }

/* ===== Magazyn fizyczny: wyszukiwarka wyda\u0144 w menu Filtry ===== */
.o_pro_issue_raw {
    border-top: 1px solid var(--bs-border-color, #dee2e6);
    margin-top: 0.5rem;
    padding-top: 0.5rem;
    min-width: 220px;
}
.o_pro_issue_raw_search {
    margin: 0;
    height: auto;
    padding: 0.25rem 0.5rem;
    font-size: 0.875rem;
}
/* Lista wyda\u0144: w <body>, ustawiana nad polem (JS), \u017ceby nie trzeba by\u0142o przewija\u0107 */
.o_pro_issue_pop {
    position: fixed;
    z-index: 1100;
    max-height: 200px;
    overflow-y: auto;
    background: var(--bs-body-bg, #fff);
    color: var(--bs-body-color, #212529);
    border: 1px solid var(--bs-border-color, #dee2e6);
    border-radius: 0.375rem;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
    padding: 0.25rem 0;
}
.o_pro_issue_pop_item {
    padding: 0.3rem 0.75rem;
    font-size: 0.875rem;
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.o_pro_issue_pop_item:hover {
    background: var(--bs-tertiary-bg, #f1f3f5);
}
.o_pro_issue_pop_empty {
    padding: 0.3rem 0.75rem;
    font-size: 0.875rem;
    color: var(--bs-secondary-color, #6c757d);
}
.o_pro_issue_facet {
    margin-right: 0.25rem;
}
.o_pro_issue_toast {
    position: fixed;
    left: 50%;
    bottom: 24px;
    transform: translateX(-50%);
    background: var(--bs-dark, #212529);
    color: #fff;
    padding: 0.5rem 1rem;
    border-radius: 0.375rem;
    font-size: 0.875rem;
    z-index: 2000;
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.2s;
}
.o_pro_issue_toast.show {
    opacity: 1;
}

/* ===== Okno "Szczeg\u00f3\u0142owe operacje": tabelka partii w prawym dolnym rogu ===== */
.o_pro_lots_panel {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 1060;
    max-width: 480px;
    max-height: 50vh;
    overflow: hidden;
    padding: 8px 10px;
    border-radius: 10px;
    border: 0.5px solid rgba(255, 255, 255, 0.12);
    background: rgba(18, 18, 20, 0.8);
    box-shadow: 0 2px 10px rgba(0, 0, 0, 0.35);
    color: #f1f3f5;
    font-size: 12.5px;
}
.o_pro_lots_head {
    font-weight: 600;
    margin-bottom: 4px;
}
.o_pro_lots_panel table {
    border-collapse: collapse;
    width: 100%;
}
.o_pro_lots_panel th {
    font-weight: 500;
    color: #adb5bd;
    text-align: left;
    padding: 2px 12px 2px 0;
    white-space: nowrap;
}
.o_pro_lots_panel td {
    padding: 2px 12px 2px 0;
    white-space: nowrap;
}
.o_pro_lots_panel .o_pro_lots_num {
    text-align: right;
    padding-right: 0;
}
.o_pro_lots_panel tr.o_pro_lots_quar td {
    color: #ff6b6b;
    font-weight: 600;
}
.o_pro_lots_panel tr.o_pro_lots_expired td {
    color: #ff6b6b;
    text-decoration: line-through;
}
.o_pro_lots_wrap.o_pro_lots_open {
    max-height: 30vh;
    overflow-y: auto;
    scrollbar-width: thin;
}
.o_pro_lots_wrap.o_pro_lots_open th {
    position: sticky;
    top: 0;
    background: #2a2b2f;
}
.o_pro_lots_more {
    display: block;
    width: 100%;
    margin-top: 4px;
    padding: 3px 0;
    font-size: 12px;
    color: #8ab4ff;
    background: transparent;
    border: 1px solid rgba(255, 255, 255, 0.15);
    border-radius: 6px;
    cursor: pointer;
}
.o_pro_lots_empty {
    color: #adb5bd;
    padding: 2px 0;
}
/* po rozwini\u0119ciu panel jest jednolity (sticky nag\u0142\u00f3wek bez ciemniejszego pasa) */
.o_pro_lots_panel:has(.o_pro_lots_open) {
    background: #2a2b2f;
}
@media print {
    .o_pro_lots_panel { display: none; }
}

/* ===== Przyj\u0119cia: import pozycji z wklejonego tekstu ===== */
.o_pro_imp_overlay {
    position: fixed;
    inset: 0;
    z-index: 2000;
    display: flex;
    align-items: center;
    justify-content: center;
    background: rgba(0, 0, 0, 0.5);
}
.o_pro_imp_box {
    width: min(760px, 94vw);
    max-height: 90vh;
    overflow: auto;
    padding: 16px;
    border-radius: 10px;
    background: var(--bs-body-bg, #fff);
    color: var(--bs-body-color, #212529);
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.4);
}
.o_pro_imp_title {
    font-size: 1.1rem;
    font-weight: 600;
    margin-bottom: 6px;
}
.o_pro_imp_hint {
    font-size: 12.5px;
    opacity: 0.75;
    margin-bottom: 8px;
}
.o_pro_imp_text {
    width: 100%;
    font-family: monospace;
    font-size: 12.5px;
    white-space: pre;
    overflow: auto;
    padding: 8px;
    border: 1px solid var(--bs-border-color, #ced4da);
    border-radius: 6px;
    background: var(--bs-body-bg, #fff);
    color: inherit;
}
.o_pro_imp_msg {
    margin: 8px 0 0;
    min-height: 1.2em;
    max-height: 30vh;
    overflow: auto;
    white-space: pre-wrap;
    font-size: 12.5px;
    color: inherit;
}
.o_pro_imp_msg.o_pro_imp_err { color: #dc3545; }
.o_pro_imp_msg.o_pro_imp_ok { color: #198754; }
.o_pro_imp_bar {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
    margin-top: 12px;
}

/* Przycisk "Import" w stopce okna zawsze na ko\u0144cu (po "Odrzu\u0107"); inne regu\u0142y ustawiaj\u0105 order: 1 i 2 */
.modal-footer .o_pro_imp_btn {
    order: 10;
}

/* K\u0142\u00f3dka obok kosza w tabeli ruch\u00f3w przyj\u0119cia (ca\u0142a pozycja naraz): zamkni\u0119ta = na kwarantannie, otwarta = bez kwarantanny */
.o_field_stock_move_one2many td.o_list_record_remove button.o_pro_qt_btn {
    display: inline-flex !important;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    width: 28px;
    height: 24px;
    margin: 0 0 0 6px;
    padding: 0;
    font-size: 0.8125rem;
    line-height: 1;
    color: #198754;
    background-color: transparent;
    border: 1px solid #198754;
    border-radius: 0.25rem;
    opacity: 1 !important;
    cursor: pointer;
    vertical-align: middle;
    transition: color 0.15s ease-in-out, background-color 0.15s ease-in-out;
}
.o_field_stock_move_one2many td.o_list_record_remove button.o_pro_qt_btn.o_pro_qt_on {
    color: #b45309;
    border-color: #b45309;
}
.o_field_stock_move_one2many td.o_list_record_remove button.o_pro_qt_btn:hover,
.o_field_stock_move_one2many td.o_list_record_remove button.o_pro_qt_btn:focus-visible {
    color: #fff !important;
    background-color: #198754 !important;
    border-color: #198754 !important;
    opacity: 1 !important;
}
.o_field_stock_move_one2many td.o_list_record_remove button.o_pro_qt_btn.o_pro_qt_on:hover,
.o_field_stock_move_one2many td.o_list_record_remove button.o_pro_qt_btn.o_pro_qt_on:focus-visible {
    background-color: #b45309 !important;
    border-color: #b45309 !important;
}
.o_field_stock_move_one2many td.o_list_record_remove button.o_pro_qt_btn i {
    color: inherit !important;
    opacity: 1 !important;
}
.o_field_stock_move_one2many td.o_list_record_remove button.o_pro_qt_btn.o_pro_busy {
    opacity: 0.5 !important;
    pointer-events: none;
}
.o_field_stock_move_one2many td.o_list_record_remove {
    white-space: nowrap;
}

/* ===== Wydania / wewn\u0119trzne: Importuj receptury ===== */
.o_pro_rc_box {
    width: min(1100px, 96vw);
}
.o_pro_rc_load {
    margin-top: 6px;
}
.o_pro_rc_card {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 6px;
    padding: 6px 8px;
    border: 1px solid var(--bs-border-color, #dee2e6);
    border-radius: 6px;
}
.o_pro_rc_ct {
    flex: 1 1 auto;
    min-width: 0;
    font-weight: 600;
    overflow-wrap: anywhere;
}
.o_pro_rc_cs {
    font-size: 12px;
    font-weight: 400;
    opacity: 0.7;
}
.o_pro_rc_card .o_pro_rc_qty {
    flex: 0 0 auto;
    width: 90px;
    text-align: right;
}
.o_pro_rc_x {
    font-size: 1.3rem;
    line-height: 1;
    text-decoration: none;
}
.o_pro_rc_box {
    display: flex;
    flex-direction: column;
    overflow: hidden;
}
.o_pro_rc_box > * {
    flex: 0 0 auto;
}
.o_pro_rc_lh {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 6px;
}
.o_pro_rc_lh[hidden],
.o_pro_rc_list[hidden] {
    display: none;
}
.o_pro_rc_ltoggle {
    padding: 2px 4px;
    font-weight: 600;
    text-decoration: none;
    color: inherit;
}
.o_pro_rc_list {
    max-height: 30vh;
    overflow: auto;
}
.o_pro_rc_prev {
    flex: 1 1 auto !important;
    min-height: 0;
    margin-top: 8px;
    overflow: auto;
}
.o_pro_rc_tbl {
    width: 100%;
    border-collapse: separate;
    border-spacing: 0;
    font-size: 13px;
}
.o_pro_rc_tbl th,
.o_pro_rc_tbl td {
    padding: 5px 10px;
    border-bottom: 1px solid var(--bs-border-color, #dee2e6);
    text-align: left;
    vertical-align: middle;
}
.o_pro_rc_tbl th {
    position: sticky;
    top: 0;
    z-index: 1;
    background: var(--bs-secondary-bg, #f1f3f5);
    font-weight: 600;
    white-space: nowrap;
    vertical-align: bottom;
}
.o_pro_rc_tbl th small {
    display: block;
    font-size: 11px;
    font-weight: 400;
    opacity: 0.65;
}
.o_pro_rc_tbl th.n,
.o_pro_rc_tbl td.n {
    text-align: right;
}
.o_pro_rc_tbl td.n {
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
}
.o_pro_rc_tbl tbody tr:nth-child(even) td {
    background: var(--bs-tertiary-bg, rgba(0, 0, 0, 0.03));
}
.o_pro_rc_tbl td.o_pro_rc_code {
    white-space: nowrap;
    color: var(--bs-secondary-color, #6c757d);
}
.o_pro_rc_tbl .o_pro_rc_out {
    border-left: 2px solid var(--bs-border-color, #dee2e6);
    font-weight: 700;
}
.o_pro_rc_tbl td.o_pro_rc_out {
    font-size: 14px;
}
.o_pro_rc_dash {
    opacity: 0.3;
}
.o_pro_rc_tbl th.o_pro_rc_notehead,
.o_pro_rc_tbl td.o_pro_rc_note {
    padding-left: 18px;
    border-left: 2px solid var(--bs-border-color, #dee2e6);
}
.o_pro_rc_tbl td.o_pro_rc_note {
    min-width: 160px;
    max-width: 260px;
    font-size: 12px;
}
.o_pro_rc_sum {
    margin-top: 8px;
    font-size: 13px;
    font-weight: 600;
}
.o_pro_rc_warn {
    font-size: 12px;
    color: #b45309;
}
.o_pro_rc_box .o_pro_imp_msg:empty {
    display: none;
}
.o_pro_rc_box .o_pro_imp_bar {
    margin-top: 10px;
}

/* ===== Wydania / wewn\u0119trzne (desktop): pozycje "Skompletuj z" pod wierszem surowca ===== */
/* wiersze surowc\u00f3w: warto\u015bci wyr\u00f3wnane w pionie */
.o_pro_dl_on table.o_list_table > tbody > tr.o_data_row > td { vertical-align: middle; }
.o_pro_dl_on table.o_list_table > tbody > tr.o_data_row > td.o_data_cell { padding-top: 8px; padding-bottom: 8px; }

/* natywne kom\u00f3rki, kt\u00f3re zast\u0119pujemy naszymi warto\u015bciami */
.o_pro_dl_on td.o_pro_dl_qcell { position: relative; color: transparent !important; }
.o_pro_dl_on td.o_pro_dl_qcell::after {
    content: attr(data-pro-q); position: absolute; inset: 0; padding: inherit;
    display: flex; align-items: center; justify-content: flex-end;
    font-weight: 600; cursor: pointer;
}
.o_pro_dl_on td.o_pro_dl_qcell[data-pro-qs="ok"]::after { color: #198754; }
.o_pro_dl_on td.o_pro_dl_qcell[data-pro-qs="part"]::after { color: #d97706; }
.o_pro_dl_on td.o_pro_dl_qcell[data-pro-qs="none"]::after { color: #dc3545; }
.o_pro_dl_on td.o_pro_dl_qcell * { visibility: hidden; }

.o_pro_dl_on td.o_pro_dl_lcell { cursor: pointer; }
.o_pro_dl_on td.o_pro_dl_lcell > .o_field_widget { display: none !important; }
.o_pro_dl_on td.o_pro_dl_lcell .o_pro_dl_tags { max-width: 100%; flex-wrap: nowrap !important; overflow: hidden; vertical-align: middle; }
.o_pro_dl_on td.o_pro_dl_lcell .o_pro_dl_tags .o_tag { flex: 0 1 auto; min-width: 0; }

.o_pro_dl_on td.o_pro_dl_pcell { position: relative; }
.o_pro_dl_on td.o_pro_dl_pcell .o-checkbox { visibility: hidden; }
.o_pro_dl_chk { position: absolute; left: 50%; top: 50%; transform: translate(-50%, -50%); margin: 0; cursor: pointer; padding: 6px; }
.o_pro_dl_chk input { width: 18px; height: 18px; margin: 0; cursor: pointer; }

/* tabela: bez paskowania (wstawiamy dodatkowe wiersze), delikatne oddzielenie surowc\u00f3w */
.o_pro_dl_on table.table-striped > tbody > tr:nth-of-type(odd) > * { --bs-table-bg-type: transparent; --bs-table-accent-bg: transparent; }
/* delikatna linia nad surowcem rysowana t\u0142em, \u017ceby nie dodawa\u0142a 1 px do wysoko\u015bci wiersza */
.o_pro_dl_on table.o_list_table > tbody > tr.o_data_row > td { background-image: linear-gradient(#dee2e6, #dee2e6); background-size: 100% 1px; background-repeat: no-repeat; background-position: top; }

/* wiersz z pozycjami */
tr.o_pro_dl_sub > td {
    padding: 2px 12px 12px 12px !important; background: transparent; border-top: 0 !important;
    border-left: 3px solid var(--bs-primary, #714b67); white-space: normal;
}
tr.o_pro_dl_sub[hidden] { display: none !important; }
.o_pro_dl_ln {
    display: grid; grid-template-columns: minmax(260px, 440px) auto 28px;
    justify-content: start; gap: 10px; align-items: center; padding: 6px 0;
}
.o_pro_dl_ln:not(.nodest) { grid-template-columns: minmax(260px, 440px) minmax(180px, 280px) auto 28px; }
.o_pro_dl_ln + .o_pro_dl_ln:not(.o_pro_dl_hd) { border-top: 1px solid #e9ecef; }
.o_pro_dl_hd { padding: 6px 0 0; font-size: 11px; text-transform: uppercase; letter-spacing: .04em; color: #6c757d; font-weight: 600; }
.o_pro_dl_c { min-width: 0; }
.o_pro_dl_c.qty { display: flex; gap: 6px; align-items: center; min-width: 215px; }
.o_pro_dl_c.qty .o_pro_dl_qty { width: 100px; flex: none; text-align: right; }
.o_pro_dl_u { font-size: 13px; color: #6c757d; min-width: 22px; }
.o_pro_dl_ro { font-weight: 600; }
.o_pro_dl_del { color: #adb5bd; text-decoration: none; padding: 4px; text-align: center; }
.o_pro_dl_del:hover { color: #dc3545; }
.o_pro_dl_panel { grid-column: 1 / -1; }
.o_pro_dl_none { margin: 6px 0; }
.o_pro_dl_ft { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding-top: 6px; border-top: 1px solid #e9ecef; margin-top: 2px; }
.o_pro_dl_add {
    width: auto; padding: 0 !important; border: 0 !important; background: none !important;
    color: var(--bs-primary, #714b67); font-weight: 500; min-height: 28px;
}
.o_pro_dl_add:hover { text-decoration: underline; }
.o_pro_dl_sum { font-weight: 600; font-size: 13px; white-space: nowrap; }
.o_pro_dl_sum[data-s="ok"] { color: #198754; }
.o_pro_dl_sum[data-s="part"] { color: #d97706; }
.o_pro_dl_sum[data-s="none"] { color: #dc3545; }

/* kontrolki w pozycjach: wygl\u0105d p\u00f3l Odoo, zwarte (nadpisuj\u0105 du\u017ce "dotykowe" rozmiary z listy mobilnej) */
.o_pro_dl_sub .o_pro_ml_in {
    min-height: 32px; font-size: 14px; border-radius: 4px; padding: 2px 8px;
    background: #fff; border: 1px solid #ced4da;
}
.o_pro_dl_sub .o_pro_ml_in:focus { border-color: var(--bs-primary, #714b67); outline: 0; box-shadow: 0 0 0 1px var(--bs-primary, #714b67); }
.o_pro_dl_sub .o_pro_ml_btn { min-height: 32px; border-radius: 4px; padding: 0 10px; font-size: 13px; }
.o_pro_dl_sub .o_pro_ml_pk_row { min-height: 40px; }
.o_pro_dl_sub .o_pro_ml_pk_row.o_pro_ml_cur {
    position: relative; min-height: 40px; border-radius: 4px; padding: 3px 30px 3px 10px;
    background: #fff; border: 1px solid #ced4da;
}
.o_pro_dl_sub .o_pro_ml_pk_row.o_pro_ml_cur::after {
    content: "\\f0ec"; font-family: FontAwesome; position: absolute; right: 11px; top: 50%;
    transform: translateY(-50%); color: #6c757d;
}
.o_pro_dl_sub .o_pro_ml_pk_row.o_pro_ml_cur:hover { border-color: #adb5bd; }
.o_pro_dl_sub .o_pro_ml_pk_row .r { max-width: 160px; font-size: 13px; color: #495057; }
.o_pro_dl_sub .o_pro_ml_pk { margin: 6px 0 2px; max-width: 760px; }
.o_pro_dl_sub .o_pro_ml_pk_hd .o_pro_ml_btn.o_pro_ml_x { width: 28px; height: 28px; min-height: 28px; border-radius: 50%; padding: 0; }
.o_pro_dl_sub .o_pro_ml_pk_list { max-height: 260px; }

/* nowy, niezapisany wiersz: bez martwego przycisku \\"Szczeg\u00f3\u0142y\\" (pozycje pojawi\u0105 si\u0119 po zapisie) */
.o_pro_dl_on tr.o_data_row.o_pro_dl_new td.o_list_button > .d-flex { visibility: hidden; }

/* ===== "Skompletuj z": okno modalne wyboru partii (desktop, wygl\u0105d dialogu Odoo) ===== */
.o_pro_dl_panel.o_pro_dl_pm {
    position: fixed; inset: 0; z-index: 1060; grid-column: auto; display: flex; align-items: flex-start;
    justify-content: center; padding: 12vh 16px 16px; background: rgba(33, 37, 41, .55); overflow: auto; cursor: default;
}
.o_pro_dl_sub .o_pro_dl_mdl {
    width: 740px; max-width: 100%; margin: 0; padding: 0; border: 0; background: #fff; color: #212529;
    border-radius: 6px; box-shadow: 0 12px 40px rgba(0, 0, 0, .3); overflow: hidden;
}
.o_pro_dl_mh { display: flex; justify-content: space-between; align-items: center; padding: 14px 20px; border-bottom: 1px solid #dee2e6; }
.o_pro_dl_mh b { font-size: 18px; font-weight: 500; }
.o_pro_dl_mx { width: 32px; height: 32px; border: 0; border-radius: 4px; background: none; color: #6c757d; cursor: pointer; }
.o_pro_dl_mx:hover { background: #f1f3f5; color: #212529; }
.o_pro_dl_ms { position: relative; padding: 12px 20px; }
.o_pro_dl_ms > i { position: absolute; left: 32px; top: 50%; transform: translateY(-50%); color: #6c757d; pointer-events: none; }
.o_pro_dl_sub .o_pro_dl_ms .o_pro_ml_in { width: 100%; box-sizing: border-box; min-height: 40px; padding-left: 34px; }
.o_pro_dl_mt, .o_pro_dl_sub .o_pro_ml_pk_row.o_pro_dl_mr {
    display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.5fr) minmax(0, .9fr) 100px 70px; column-gap: 10px; align-items: center;
}
.o_pro_dl_mt { padding: 6px 20px; font-size: 12px; color: #6c757d; background: #f8f9fa; border-top: 1px solid #dee2e6; border-bottom: 1px solid #dee2e6; }
.o_pro_dl_mt > span:nth-child(n+4), .o_pro_dl_mr .c4, .o_pro_dl_mr .c5 { text-align: right; }
.o_pro_dl_sub .o_pro_dl_ml { max-height: min(46vh, 340px); overflow-y: auto; margin: 0; }
.o_pro_dl_sub .o_pro_ml_pk_row.o_pro_dl_mr {
    width: 100%; min-height: 48px; padding: 6px 20px; border: 0; border-bottom: 1px solid #eef0f2; border-radius: 0;
    background: #fff; text-align: left; font-size: 14px; color: #212529; cursor: pointer;
}
.o_pro_dl_sub .o_pro_ml_pk_row.o_pro_dl_mr:hover { background: #f8f9fa; }
.o_pro_dl_sub .o_pro_ml_pk_row.o_pro_dl_mr.on { background: #f5eef3; box-shadow: inset 3px 0 0 var(--bs-primary, #714b67); }
.o_pro_dl_mr .c1 { font-weight: 400; }
.o_pro_dl_mr .c2 b { font-weight: 600; }
.o_pro_dl_mr .c3 { color: #6c757d; }
.o_pro_dl_mr .c2 { overflow-wrap: anywhere; }
.o_pro_dl_mr .c1 small { display: block; font-size: 11px; color: #6c757d; }
.o_pro_dl_mr .c5 { color: #017e84; font-weight: 500; }
.o_pro_dl_me { padding: 16px 20px; }
.o_pro_dl_mf { display: flex; justify-content: flex-end; padding: 12px 20px; background: #f8f9fa; border-top: 1px solid #dee2e6; }
.o_pro_dl_mc { height: 36px; padding: 0 16px; border: 1px solid #ced4da; border-radius: 4px; background: #fff; font-size: 14px; cursor: pointer; }
.o_pro_dl_mc:hover { background: #f1f3f5; }

.o_pro_dl_sub .o_pro_dl_ml:last-child { margin-bottom: 14px; }

/* tylko do odczytu (np. zrealizowany transfer): "Skompletuj z" bez wygl\u0105du pola edytowalnego */
.o_pro_dl_sub div.o_pro_ml_pk_row.o_pro_ml_cur { padding-left: 0; padding-right: 0; border-color: transparent; background: transparent; cursor: default; }
.o_pro_dl_sub div.o_pro_ml_pk_row.o_pro_ml_cur::after { content: none; }


/* do czasu wczytania danych i przycisk\u00f3w tabela ruch\u00f3w jest niewidoczna (miejsce zostaje, nic nie skacze) */
div[name="move_ids"].o_field_stock_move_one2many.o_pro_dl_wait table.o_list_table { visibility: hidden; }

/* wiersze tabeli: bez szarego t\u0142a w stanie spoczynku (tak\u017ce po zaznaczeniu), lekkie pod\u015bwietlenie tylko po najechaniu na wiersz surowca;
   wiersz z pozycjami (o_pro_dl_sub) nigdy si\u0119 nie pod\u015bwietla */
.o_pro_dl_on table.o_list_table > tbody > tr.o_data_row > td,
.o_pro_dl_on table.o_list_table > tbody > tr.o_pro_dl_sub > td {
    --bs-table-bg-state: transparent; --bs-table-bg-type: transparent; --bs-table-accent-bg: transparent; --bs-table-hover-bg: transparent;
    box-shadow: none !important; background-color: transparent !important;
}
.o_pro_dl_on table.o_list_table > tbody > tr.o_data_row:hover > td { background-color: #f1f3f5 !important; }

/* "Przechowuj w": wiersze listy w oknie modalnym */
.o_pro_dl_sub .o_pro_ml_pk_row.o_pro_dl_dr {
    display: flex; width: 100%; min-height: 44px; padding: 6px 20px; border: 0; border-bottom: 1px solid #eef0f2; border-radius: 0;
    background: #fff; text-align: left; font-size: 14px; color: #212529; cursor: pointer;
}
.o_pro_dl_sub .o_pro_ml_pk_row.o_pro_dl_dr:hover { background: #f8f9fa; }
.o_pro_dl_dr b { font-weight: 400; }

/* brak wynik\u00f3w w oknie modalnym */
.o_pro_dl_sub .o_pro_dl_ml .o_pro_ml_pk_empty { padding: 20px; font-size: 14px; text-align: center; color: #6c757d; }
.o_pro_dl_sub .o_pro_dl_ml .o_pro_ml_add { display: block; margin: 0 auto 16px; width: auto; padding: 0 14px; }

/* kolumna popytu: kr\u00f3tsza nazwa, a przy transferze z nawa\u017calni (popyt 0) informacyjnie stan na nawa\u017calni */
.o_pro_dl_on th[data-name="product_uom_qty"] > div > span:first-child { position: relative; color: transparent; }
.o_pro_dl_on th[data-name="product_uom_qty"] > div > span:first-child::after {
    content: "Stan"; position: absolute; inset: 0; text-align: right; color: var(--bs-body-color, #212529);
}
.o_pro_dl_on td.o_pro_dl_dcell { position: relative; color: transparent !important; }
.o_pro_dl_on td.o_pro_dl_dcell::after {
    content: attr(data-pro-d); position: absolute; inset: 0; padding: inherit;
    display: flex; align-items: center; justify-content: flex-end; color: var(--bs-body-color, #212529);
}

/* lista miejsc w oknie "Przechowuj w": sta\u0142a wysoko\u015b\u0107, \u017ceby okno nie ros\u0142o po doci\u0105gni\u0119ciu wynik\u00f3w */
.o_pro_dl_sub .o_pro_dl_ml.o_pro_ml_dl_list { min-height: min(46vh, 340px); }

/* "Przechowuj w": domy\u015blna ramka; czerwone migni\u0119cie dopiero po pr\u00f3bie skompletowania bez miejsca */
.o_pro_dl_sub .o_pro_ml_in.o_pro_dl_flash,
.o_pro_dl_sub .o_pro_ml_in.o_pro_ml_flash { border-color: #dc3545; box-shadow: 0 0 0 2px rgba(220, 53, 69, .25); }

.o_pro_dl_c.dest { display: flex; gap: 6px; align-items: center; }
.o_pro_dl_c.dest .o_pro_ml_sel { flex: 1; min-width: 0; }

/* ===== "Przechowuj w": pole z podpowiedziami + okno "Wyszukaj wi\u0119cej\u2026" (telefon i komputer) ===== */
.o_pro_dd { position: relative; flex: 1 1 0; min-width: 0; }
.o_pro_dd .o_pro_dd_in { width: 100%; padding-right: 40px; text-overflow: ellipsis; }
.o_pro_dd .o_pro_dd_in::placeholder { color: #adb5bd; }
.o_pro_dd_lupa {
    position: absolute; top: 0; right: 0; bottom: 0; width: 38px; padding: 0; border: 0; background: none;
    color: #6c757d; cursor: pointer; border-radius: 0 6px 6px 0;
}
.o_pro_dd_lupa:hover { color: var(--bs-primary, #714b67); }
.o_pro_dd_in.o_pro_ml_flash { border-color: #dc3545; box-shadow: 0 0 0 2px rgba(220, 53, 69, .25); }

/* lista podpowiedzi (jak dropdown many2one) */
.o_pro_dd_menu {
    position: fixed; z-index: 1085; margin: 0; padding: 4px 0; list-style: none; overflow-y: auto; overscroll-behavior: contain;
    background: #fff; color: #212529; border: 1px solid rgba(0, 0, 0, .15); border-radius: 6px; box-shadow: 0 8px 24px rgba(0, 0, 0, .18);
}
.o_pro_dd_it { padding: 9px 14px; font-size: 14px; line-height: 1.3; cursor: pointer; overflow-wrap: anywhere; }
.o_pro_dd_it.on, .o_pro_dd_it:hover { background: #f1f3f5; }
.o_pro_dd_pre { color: #6c757d; }
.o_pro_dd_hl { color: var(--bs-primary, #714b67); font-weight: 700; }
.o_pro_dd_moreit { border-top: 1px solid #eef0f2; color: var(--bs-primary, #714b67); font-style: italic; }
.o_pro_dd_nores { padding: 9px 14px; font-size: 13px; color: #6c757d; }

/* okno wyszukiwania */
body.o_pro_dd_lock { overflow: hidden; }
.o_pro_dd_ov {
    position: fixed; inset: 0; z-index: 1075; display: flex; align-items: flex-start; justify-content: center;
    padding: 6vh 16px 16px; background: rgba(33, 37, 41, .55); overflow: auto;
}
.o_pro_dd_md {
    display: flex; flex-direction: column; width: 900px; max-width: 100%; max-height: 88vh; background: #fff; color: #212529;
    border-radius: 6px; box-shadow: 0 12px 40px rgba(0, 0, 0, .3); overflow: hidden;
}
.o_pro_dd_mh { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 20px; border-bottom: 1px solid #dee2e6; }
.o_pro_dd_mh h4 { margin: 0; font-size: 18px; font-weight: 500; }
.o_pro_dd_x { flex: none; width: 36px; height: 36px; border: 0; border-radius: 4px; background: none; color: #6c757d; cursor: pointer; }
.o_pro_dd_x:hover { background: #f1f3f5; color: #212529; }
.o_pro_dd_mt { display: flex; align-items: center; gap: 12px; padding: 10px 20px; border-bottom: 1px solid #eef0f2; }
.o_pro_dd_sw { position: relative; flex: 1 1 auto; min-width: 0; }
.o_pro_dd_sw > i { position: absolute; left: 12px; top: 50%; transform: translateY(-50%); color: #6c757d; pointer-events: none; }
.o_pro_dd_si {
    width: 100%; box-sizing: border-box; min-height: 42px; padding: 4px 10px 4px 34px; font-size: 16px;
    border: 1px solid #ced4da; border-radius: 6px; background: #fff; color: #212529;
}
.o_pro_dd_si:focus { outline: 2px solid var(--bs-primary, #714b67); outline-offset: -1px; }
.o_pro_dd_pg { flex: none; display: flex; align-items: center; gap: 6px; white-space: nowrap; font-size: 14px; }
.o_pro_dd_pb { width: 36px; height: 36px; border: 1px solid #ced4da; border-radius: 4px; background: #fff; color: #495057; cursor: pointer; }
.o_pro_dd_pb:disabled { opacity: .4; cursor: default; }
.o_pro_dd_mb { flex: 1 1 auto; min-height: 120px; overflow: auto; -webkit-overflow-scrolling: touch; }
.o_pro_dd_tb { width: 100%; border-collapse: collapse; font-size: 14px; }
.o_pro_dd_tb th {
    position: sticky; top: 0; z-index: 1; padding: 8px 12px; text-align: left; font-size: 12px; font-weight: 600; color: #6c757d;
    background: #f8f9fa; border-bottom: 1px solid #dee2e6; white-space: nowrap;
}
.o_pro_dd_tb td { padding: 9px 12px; border-bottom: 1px solid #eef0f2; vertical-align: middle; }
.o_pro_dd_tb tbody tr[data-id] { cursor: pointer; }
.o_pro_dd_tb tbody tr[data-id]:hover { background: #f1f3f5; }
.o_pro_dd_tb tbody tr.on { background: #f5eef3; box-shadow: inset 3px 0 0 var(--bs-primary, #714b67); }
.o_pro_dd_tb td.c1 { overflow-wrap: anywhere; }
.o_pro_dd_tb .o_pro_dd_sub { display: none; margin-top: 2px; font-size: 11px; color: #6c757d; }
.o_pro_dd_empty td { padding: 22px; text-align: center; color: #6c757d; }
.o_pro_dd_tb tbody.o_pro_dd_busy { opacity: .5; }
.o_pro_dd_mf { display: flex; justify-content: flex-start; padding: 12px 20px; background: #f8f9fa; border-top: 1px solid #dee2e6; }
.o_pro_dd_cl { min-height: 38px; padding: 0 18px; border: 1px solid var(--bs-primary, #714b67); border-radius: 4px; background: var(--bs-primary, #714b67); color: #fff; font-size: 14px; cursor: pointer; }

/* telefon: okno na ca\u0142y ekran, tabela uproszczona do jednej kolumny (typ i "pusta" pod nazw\u0105) */
@media (max-width: 767px) {
    .o_pro_dd_ov { padding: 0; align-items: stretch; }
    .o_pro_dd_md { width: 100%; max-height: none; height: 100%; border-radius: 0; }
    .o_pro_dd_mh, .o_pro_dd_mt, .o_pro_dd_mf { padding-left: 12px; padding-right: 12px; }
    .o_pro_dd_mt { flex-wrap: wrap; }
    .o_pro_dd_pg { margin-left: auto; }
    .o_pro_dd_tb th:nth-child(n+2), .o_pro_dd_tb td.c2, .o_pro_dd_tb td.c3, .o_pro_dd_tb td.c4 { display: none; }
    .o_pro_dd_tb td { padding: 12px; font-size: 15px; }
    .o_pro_dd_tb .o_pro_dd_sub { display: block; }
    .o_pro_dd_cl { width: 100%; min-height: 44px; }
    .o_pro_dd_it { padding: 12px 14px; font-size: 15px; }
}

/* ===== Podgl\u0105d zdj\u0119\u0107 w komentarzach / aktywno\u015bciach ===== */
a.o_pro_ci { display: block; margin: 6px 0 4px; width: fit-content; max-width: 100%; }
a.o_pro_ci img {
    display: block; max-width: min(100%, 360px); max-height: 280px; object-fit: contain;
    border: 1px solid #dee2e6; border-radius: 6px; background: #f8f9fa; cursor: zoom-in;
}
.o_pro_ci_lb {
    position: fixed; inset: 0; z-index: 2000; background: rgba(0, 0, 0, .85);
    display: flex; align-items: center; justify-content: center; cursor: zoom-out; padding: 16px;
}
.o_pro_ci_lb img { max-width: 100%; max-height: 100%; object-fit: contain; border-radius: 4px; }

/* ===== Operacje -> Kwarantanna: Magazyn fizyczny tylko do podgl\u0105du (body.o_pro_qv ustawia skrypt) ===== */
/* bez "Nowe" i innych przycisk\u00f3w nad list\u0105 */
body.o_pro_qv .o_inventory_report_list_view .o_control_panel_main_buttons {
    display: none !important;
}
/* po zaznaczeniu: bez Zastosuj / Wyczy\u015b\u0107 / Wniosek o zliczenie / Drukuj */
body.o_pro_qv .o_inventory_report_list_view .o_selection_container button[name="stock.action_stock_inventory_adjustement_name"],
body.o_pro_qv .o_inventory_report_list_view .o_selection_container button[name="action_reset"],
body.o_pro_qv .o_inventory_report_list_view .o_selection_container button[name="stock.action_stock_request_count"],
body.o_pro_qv .o_inventory_report_list_view .o_selection_container .o_cp_action_menus > .d-inline-block:has(.fa-print) {
    display: none !important;
}
/* ilo\u015b\u0107 nie do zmiany: kom\u00f3rki ilo\u015bci nie wygl\u0105daj\u0105 jak pola edytowalne */
body.o_pro_qv .o_inventory_report_list_view td[name="quantity"],
body.o_pro_qv .o_inventory_report_list_view td[name="inventory_quantity"],
body.o_pro_qv .o_inventory_report_list_view td[name="inventory_quantity_auto_apply"],
body.o_pro_qv .o_inventory_report_list_view td[name="inventory_diff_quantity"] {
    cursor: default;
}
body.o_pro_qv .o_inventory_report_list_view td[name="inventory_quantity"] input,
body.o_pro_qv .o_inventory_report_list_view td[name="quantity"] input {
    pointer-events: none;
}

/* do czasu ustawienia faset i nazwy widoku kwarantanny lista (z paskiem Magazynu fizycznego) jest niewidoczna - bez migni\u0119cia */
body.o_pro_qv:not(.o_pro_qv_ready) .o_inventory_report_list_view {
    visibility: hidden !important;
}
/* menu Akcje: opr\u00f3cz naszej pozycji nic si\u0119 nie pokazuje */
body.o_pro_qv .o-dropdown--menu:has(.o_pro_rq_item) > :not(.o_pro_rq_item) {
    display: none !important;
}

/* kolumna "Data przyj\u0119cia" jest dodawana do widoku Magazynu fizycznego zawsze - poza Kwarantann\u0105 j\u0105 chowamy */
body:not(.o_pro_qv) .o_inventory_report_list_view th[data-name="in_date"],
body:not(.o_pro_qv) .o_inventory_report_list_view td[name="in_date"] {
    display: none !important;
}
/* Kwarantanna: bez kolumn Przeliczone i R\u00f3\u017cnica */
body.o_pro_qv .o_inventory_report_list_view th[data-name="inventory_quantity"],
body.o_pro_qv .o_inventory_report_list_view td[name="inventory_quantity"],
body.o_pro_qv .o_inventory_report_list_view th[data-name="inventory_diff_quantity"],
body.o_pro_qv .o_inventory_report_list_view td[name="inventory_diff_quantity"] {
    display: none !important;
}

/* Kwarantanna: ukryte kolumny (Zaplanowane, U\u017cytkownik, Cena partii, Warto\u015b\u0107) - klas\u0119 nadaje qvHideColumns */
body.o_pro_qv .o_inventory_report_list_view .o_pro_qv_hidecol {
    display: none !important;
}

/* skr\u00f3t "Kwarantanna" na pulpicie: w trakcie przej\u015bcia nie reaguje na kolejne klikni\u0119cia */
.o_pro_qh_tile.o_pro_qh_busy {
    opacity: 0.6;
    pointer-events: none;
}

.o_pro_qh_tile img.o_pro_qh_noicon {
    opacity: 0;
}

/* wyszukiwarka: podpowied\u017a "Data przyj\u0119cia" tylko w Kwarantannie (poza ni\u0105 chowa j\u0105 qvHideInDateSearch) */
.o_pro_qv_nosearch {
    display: none !important;
}

/* ===== Magazyn fizyczny: Aktualizuj stany z arkusza ===== */
.o_pro_su_box { width: min(860px, 96vw); }
.o_pro_su_form { display: flex; flex-wrap: wrap; gap: 10px 14px; margin-bottom: 8px; }
.o_pro_su_form label { display: flex; flex-direction: column; font-size: 12px; gap: 2px; }
.o_pro_su_form input, .o_pro_su_form select {
    font-size: 13px; padding: 3px 6px; border: 1px solid var(--bs-border-color, #ced4da);
    border-radius: 4px; background: var(--bs-body-bg, #fff); color: inherit;
}
.o_pro_su_form label.o_pro_su_chk { flex-direction: row; align-items: flex-end; font-size: 13px; }
.o_pro_su_form .o_pro_su_chk input { padding: 0; margin-right: 4px; }
.o_pro_su_out { white-space: normal; }
.o_pro_su_tbl { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.o_pro_su_tbl th { text-align: left; font-weight: 500; opacity: .7; padding: 2px 8px 2px 0; }
.o_pro_su_tbl td { padding: 2px 8px 2px 0; border-top: 1px solid var(--bs-border-color, #dee2e6); }
.o_pro_su_tbl .n { text-align: right; white-space: nowrap; }
.o_pro_su_zero td:last-child { color: #dc3545; }
.o_pro_su_create td:last-child { color: #198754; }
.o_pro_su_sum { margin-top: 8px; font-size: 13px; }
.o_pro_su_warn { margin-top: 8px; padding: 6px 8px; font-size: 12.5px; border-left: 3px solid #fd7e14; background: rgba(253, 126, 20, .1); }

/* Przycisk "Import" po lewej stronie pagera; przyciski panelu bez zawijania tekstu */
.o_inventory_report_list_view .o_cp_pager:has(.o_pro_su_btn) { display: flex; align-items: center; gap: 8px; }
.o_pro_su_btn { white-space: nowrap; }
/* Import pojawia si\u0119 razem ze strza\u0142kami pagera (pager ukryty do data-pager-ready) */
.o_list_view.o_action:not([data-pager-ready]) .o_cp_pager .o_pro_su_btn {
    opacity: 0 !important;
    pointer-events: none !important;
}
.o_inventory_report_list_view .o_control_panel_main_buttons .btn,
.o_inventory_report_list_view .o_cp_pager .btn { white-space: nowrap; }

.o_pro_su_form label.o_pro_su_chk { align-items: flex-end; }
.o_pro_su_chk > span { display: inline-flex; align-items: center; height: 30px; gap: 6px; }
.o_pro_su_form .o_pro_su_chk input { margin: 0; }
`;
    (document.head || document.documentElement).appendChild(style);

    // ---- Wspolne wywolania RPC Odoo (fetch /web/dataset/call_kw) ----
    async function rpcSearchRead(model, domain, fields, extra) {
        const res = await fetch(`/web/dataset/call_kw/${model}/search_read`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                jsonrpc: '2.0',
                method: 'call',
                params: {
                    model,
                    method: 'search_read',
                    args: [domain],
                    kwargs: Object.assign({ fields }, extra || {}),
                },
            }),
        });
        const json = await res.json();
        if (json.error) throw new Error(json.error.data?.message || 'RPC error');
        return json.result;
    }

    async function rpcWrite(model, ids, vals) {
        const res = await fetch(`/web/dataset/call_kw/${model}/write`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                jsonrpc: '2.0',
                method: 'call',
                params: { model, method: 'write', args: [ids, vals], kwargs: {} },
            }),
        });
        const json = await res.json();
        if (json.error) throw new Error(json.error.data?.message || 'RPC error');
        return json.result;
    }

    async function rpcCall(model, method, args, kwargs) {
        const res = await fetch(`/web/dataset/call_kw/${model}/${method}`, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                jsonrpc: '2.0',
                method: 'call',
                params: { model, method, args: args || [], kwargs: kwargs || {} },
            }),
        });
        const json = await res.json();
        if (json.error) throw new Error(json.error.data?.message || json.error.message || 'RPC error');
        return json.result;
    }

    function getScope(counterEl) {
        return counterEl.closest('.o_field_x2many') || counterEl.closest('.o_action');
    }

    function clearIdle(scope) {
        const t = idleTimers.get(scope);
        if (t) clearTimeout(t);
        idleTimers.delete(scope);
    }

    // Lista, kt\u00f3ra zosta\u0142a ju\u017c raz ods\u0142oni\u0119ta - przy kolejnych prze\u0142adowaniach
    // (np. po usuni\u0119ciu filtra) nie chowamy jej ponownie, tylko rozszerzamy "w locie".
    const revealed = new WeakSet();

    // Lista z domy\u015blnym filtrem (Przyj\u0119cia / Wewn\u0119trzne) nie jest ods\u0142aniana, dop\u00f3ki skrypt nie sprawdzi
    // (i ewentualnie nie ustawi) w\u0142a\u015bciwego filtra. Wcze\u015bniej lista mog\u0142a si\u0119 ods\u0142oni\u0107 z niew\u0142a\u015bciw\u0105
    // zawarto\u015bci\u0105, a chwil\u0119 p\u00f3\u017aniej filtr by\u0142 przestawiany, co wygl\u0105da\u0142o jak przeskok.
    // Po FAV_GATE_MS ods\u0142aniamy w ka\u017cdym razie, \u017ceby lista nigdy nie zosta\u0142a ukryta na sta\u0142e.
    // Lista stan\u00f3w otwarta z produktu jest dodatkowo trzymana ukryta, dop\u00f3ki nie ma w niej filtra i sortowania
    // po dacie wa\u017cno\u015bci (quantSortDone) - \u017ceby nie by\u0142o wida\u0107 przej\u015bcia z sortowania po miejscu na dat\u0119.
    function favGateOpen(scope) {
        if (!scope.matches || !scope.matches('.o_list_view.o_action')) return true;
        const quantWait =
            scope.classList.contains('o_inventory_report_list_view') &&
            isQuantListFromProduct(scope) &&
            !quantSortDone.has(scope) &&
            !quantListDone;
        if (!quantWait && favHandled.has(scope) && !favPending.has(scope)) return true;
        let t = favSeen.get(scope);
        if (!t) favSeen.set(scope, (t = Date.now()));
        const left = (quantWait ? QUANT_GATE_MS : FAV_GATE_MS) - (Date.now() - t);
        if (left <= 0) return true;
        if (!favGateTimer.has(scope)) {
            favGateTimer.add(scope);
            setTimeout(() => {
                favGateTimer.delete(scope);
                if (scope.isConnected) scan();
            }, left + 50);
        }
        return false;
    }

    function setReady(scope, ready) {
        if (ready) {
            if (!favGateOpen(scope)) return;
            scope.setAttribute('data-pager-ready', '');
            revealed.add(scope);
        } else {
            scope.removeAttribute('data-pager-ready');
        }
    }

    function hideUnlessRevealed(scope) {
        if (!revealed.has(scope)) setReady(scope, false);
    }

    function finish(scope) {
        const state = states.get(scope);
        if (state && state.timer) clearTimeout(state.timer);
        states.delete(scope);
        clearIdle(scope);
        setReady(scope, true);
    }

    // Lista bez pagera: odkrywamy dopiero po kr\u00f3tkiej chwili spokoju w DOM,
    // \u017ceby pager renderowany z op\u00f3\u017anieniem nie zd\u0105\u017cy\u0142 mign\u0105\u0107 40 pozycjami.
    function scheduleReadyIfNoPager(scope) {
        if (favPending.has(scope) || sortFixing.has(scope)) return;
        if (scope.hasAttribute('data-pager-ready')) return;
        if (!scope.querySelector('.o_pager_counter') && states.has(scope)) {
            // pager znikn\u0105\u0142 po rozszerzeniu limitu - ods\u0142aniamy od razu
            finish(scope);
            return;
        }
        if (scope.querySelector('.o_pager_counter')) {
            clearIdle(scope);
            return;
        }
        if (idleTimers.has(scope)) return;
        idleTimers.set(scope, setTimeout(() => {
            idleTimers.delete(scope);
            if (!scope.isConnected) return;
            if (favPending.has(scope) || sortFixing.has(scope)) return;
            if (scope.querySelector('.o_pager_counter')) return;
            setReady(scope, true);
        }, NO_PAGER_GRACE_MS));
    }

    // Pager klika i fokusuje swoje pole, co zabiera fokus z wyszukiwarki (po kazdym przeladowaniu listy
    // limit wraca do domyslnego). Dlatego: (1) nie ruszamy pagera, gdy ktos wlasnie pisze w polu tekstowym,
    // (2) po zmianie limitu oddajemy fokus i pozycje kursora temu polu.
    let lastTypedAt = 0;
    ['input', 'keydown'].forEach((evName) =>
        document.addEventListener(
            evName,
            (ev) => {
                const t = ev.target;
                if (t && t.tagName === 'INPUT' && !(t.closest && t.closest('.o_pager'))) lastTypedAt = Date.now();
            },
            true
        )
    );
    const PAGER_TYPING_IDLE_MS = 900;
    function userIsTyping() {
        const a = document.activeElement;
        if (!a || (a.tagName !== 'INPUT' && a.tagName !== 'TEXTAREA' && !a.isContentEditable)) return false;
        if (a.closest && a.closest('.o_pager')) return false;
        return Date.now() - lastTypedAt < PAGER_TYPING_IDLE_MS;
    }

    function bumpPager(counterEl, scope, desiredEnd) {
        const valueEl = counterEl.querySelector('.o_pager_value');
        const prevFocus = document.activeElement;
        let prevSel = null;
        try {
            if (prevFocus && typeof prevFocus.selectionStart === 'number') prevSel = [prevFocus.selectionStart, prevFocus.selectionEnd];
        } catch (e) {}
        const restoreFocus = () => {
            if (!prevFocus || !prevFocus.isConnected || prevFocus === document.activeElement) return;
            if (prevFocus.closest && prevFocus.closest('.o_pager')) return;
            prevFocus.focus({ preventScroll: true });
            try {
                if (prevSel) prevFocus.setSelectionRange(prevSel[0], prevSel[1]);
            } catch (e) {}
        };
        busy.add(scope);

        valueEl.click();

        setTimeout(() => {
            const input = counterEl.querySelector('input');
            if (!input) {
                busy.delete(scope);
                return;
            }

            input.focus();
            input.select();

            nativeInputValueSetter.call(input, `1-${desiredEnd}`);
            input.dispatchEvent(new Event('input', { bubbles: true }));

            input.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'Enter',
                    code: 'Enter',
                    keyCode: 13,
                    which: 13,
                    bubbles: true,
                })
            );

            setTimeout(restoreFocus, 0);
            setTimeout(restoreFocus, 80);
            setTimeout(() => busy.delete(scope), 1000);
        }, 30);
    }

    function handlePager(counterEl) {
        const scope = getScope(counterEl);
        if (!scope) return;
        // trwa prze\u0142\u0105czanie domy\u015blnego filtra - czekamy, a\u017c lista si\u0119 prze\u0142aduje
        if (favPending.has(scope)) return;

        clearIdle(scope);

        const valueEl = counterEl.querySelector('.o_pager_value');
        const limitEl = counterEl.querySelector('.o_pager_limit');
        if (!valueEl || !limitEl) return;

        const state = states.get(scope);

        if (valueEl.tagName === 'INPUT') {
            if (state) hideUnlessRevealed(scope);
            return;
        }

        const match = valueEl.textContent.trim().match(/(\d+)\s*-\s*(\d+)/);
        const total = parseInt(limitEl.textContent.trim(), 10);
        if (!match || !total) {
            finish(scope);
            return;
        }

        const desiredEnd = Math.min(TARGET_LIMIT, total);
        if (parseInt(match[2], 10) >= desiredEnd) {
            finish(scope);
            return;
        }

        if (busy.has(scope)) {
            hideUnlessRevealed(scope);
            return;
        }

        let current = state;
        if (!current || current.desiredEnd !== desiredEnd) {
            if (current && current.timer) clearTimeout(current.timer);
            current = { attempts: 0, desiredEnd, timer: null };
            states.set(scope, current);
        }

        if (current.attempts >= MAX_ATTEMPTS) {
            setReady(scope, true);
            return;
        }

        // ktos pisze (np. w wyszukiwarce) - nie przejmujemy fokusu, ponawiamy po chwili
        if (userIsTyping()) {
            hideUnlessRevealed(scope);
            clearTimeout(current.retry);
            current.retry = setTimeout(() => {
                if (scope.isConnected) scan();
            }, 350);
            return;
        }

        current.attempts++;
        if (current.timer) clearTimeout(current.timer);
        current.timer = setTimeout(() => setReady(scope, true), 3000);
        hideUnlessRevealed(scope);
        bumpPager(counterEl, scope, desiredEnd);
    }

    // ---- Domy\u015blny filtr (ulubiony) na listach "Przyj\u0119cia" / "Wewn\u0119trzne" ----
    // Nazwa ulubionego filtra jest taka sama jak nazwa widoku w breadcrumbie.
    const FAVORITE_TITLES = new Set(['Fluffy: Przyj\u0119cia', 'Fluffy: Wewn\u0119trzne']);

    // ---- Domy\u015blny filtr ustawiany ju\u017c w odpowiedzi serwera ----
    // Przechwytujemy odpowiedzi akcji (nazwa widoku) i get_views (lista ulubionych filtr\u00f3w)
    // i przestawiamy is_default, zanim Odoo wyrenderuje list\u0119. Dzi\u0119ki temu w\u0142a\u015bciwy filtr
    // jest aktywny od pierwszego renderu, bez przeskakiwania. DOM-owy ensureDefaultFavorite
    // zostaje tylko jako zabezpieczenie.
    let lastActionName = null;

    // ---- Limit pozycji w tabeli ruch\u00f3w ustawiany ju\u017c w definicji widoku ----
    // Odoo domy\u015blnie wczytuje w polach one2many tylko 40 pozycji (pager "1-40 / N"). Zamiast rozszerza\u0107 limit
    // po fakcie (co przy zapisie na chwil\u0119 pokazuje podzia\u0142 na strony), dopisujemy limit do definicji widoku,
    // wi\u0119c ka\u017cde wczytanie i zapis od razu dotyczy TARGET_LIMIT pozycji.
    const X2MANY_LIMIT_FIELDS = ['move_ids'];

    function addX2ManyLimit(arch, field, limit) {
        const re = new RegExp(
            '(<field\\b[^>]*\\bname="' + field + '"[^>]*[^/]>\\s*<(?:list|tree)\\b)([^>]*>)'
        );
        const m = arch.match(re);
        if (!m || /\blimit\s*=/.test(m[2])) return arch;
        return arch.replace(re, '$1 limit="' + limit + '"$2');
    }

    // ---- Domy\u015blne sortowanie listy stan\u00f3w (po wej\u015bciu z produktu) po dacie wa\u017cno\u015bci ----
    // Okno czasu otwiera klik w "Ilo\u015b\u0107 na stanie" (action_open_quants) - tak\u017ce ten automatyczny
    // z redirectProductToQuants. Do arch listy stock.quant dopisujemy default_order, wi\u0119c lista
    // \u0142aduje si\u0119 od razu posortowana (rosn\u0105co: najkr\u00f3tsza wa\u017cno\u015b\u0107 na g\u00f3rze, puste na ko\u0144cu),
    // a strza\u0142ka sortowania w nag\u0142\u00f3wku jest zgodna. Kolejne klikni\u0119cie w nag\u0142\u00f3wek dzia\u0142a normalnie.
    const QUANT_SORT_WINDOW_MS = 20000;
    const QUANT_SORT_FIELDS = ['expiration_date', 'removal_date']; // pierwsze pole obecne w widoku
    let quantSortUntil = 0;
    // Ile pierwszych zapyta\u0144 o list\u0119 stan\u00f3w (po wej\u015bciu z produktu) dostaje wymuszone sortowanie po dacie.
    // Ograniczone licznikiem, \u017ceby p\u00f3\u017aniejsze r\u0119czne sortowanie u\u017cytkownika nie by\u0142o nadpisywane.
    let quantOrderLeft = 0;

    // Ulubiony filtr listy stan\u00f3w otwieranej z produktu (zapisany filtr Odoo o tej nazwie).
    // Ustawiamy go jako domy\u015blny ju\u017c w odpowiedzi get_views, wi\u0119c jest aktywny od pierwszego renderu
    // i lista nie przeskakuje z domy\u015blnego filtra Odoo na ten.
    const QUANT_DEFAULT_FAVORITE = 'SUROWCE';

    document.addEventListener(
        'click',
        (ev) => {
            const t = ev.target;
            if (t && t.closest && t.closest('[name="action_open_quants"]')) {
                quantSortUntil = Date.now() + QUANT_SORT_WINDOW_MS;
                quantOrderLeft = 2;
                quantListDone = false;
            }
        },
        true
    );

    function addQuantDefaultOrder(arch, models) {
        const m = arch.match(/<(?:list|tree)\b[^>]*>/);
        if (!m || !/inventory_report_list/.test(m[0])) return arch;
        const field = QUANT_SORT_FIELDS.find((f) => new RegExp('<field\\b[^>]*\\bname="' + f + '"').test(arch) ||
            (models && models['stock.quant'] && models['stock.quant'][f]));
        if (!field) return arch;
        const wanted = field + ' asc';
        const cur = m[0].match(/\bdefault_order\s*=\s*"([^"]*)"/);
        let tag;
        if (cur) {
            if (cur[1].trim().startsWith(field)) return arch;
            tag = m[0].replace(cur[0], 'default_order="' + wanted + ', ' + cur[1] + '"');
        } else {
            tag = m[0].replace(/^<(list|tree)\b/, '<$1 default_order="' + wanted + '"');
        }
        return arch.replace(m[0], tag);
    }

    // Zabezpieczenie w DOM: lista stan\u00f3w otwarta z produktu (okruszki: Produkty > formularz > lista)
    // ma mie\u0107 aktywne sortowanie rosn\u0105ce po dacie wa\u017cno\u015bci (fa-sort-asc + table-active). Je\u015bli go nie ma,
    // klikamy nag\u0142\u00f3wek (1. klik = rosn\u0105co, 2. = malej\u0105co). Robimy to raz na list\u0119 (WeakSet), wi\u0119c p\u00f3\u017aniejsze
    // r\u0119czne zmiany sortowania przez u\u017cytkownika nie s\u0105 nadpisywane.
    // Ustawienie pocz\u0105tkowe (filtr + sortowanie po dacie) robimy RAZ na wej\u015bcie na list\u0119, a nie raz na element DOM.
    // Gdy Odoo przemontuje list\u0119 przy zmianie sortowania, nowy element nie mo\u017ce by\u0107 traktowany jak \u015bwie\u017ce wej\u015bcie
    // (inaczej skrypt cofa\u0142 sortowanie u\u017cytkownika na dat\u0119 i chowa\u0142 tabel\u0119 - st\u0105d miganie).
    let quantListDone = false;
    function markQuantDone(list) {
        quantSortDone.add(list);
        quantListDone = true;
        quantOrderLeft = 0; // dalsze zapytania (r\u0119czne sortowanie) id\u0105 bez ingerencji
    }
    const QUANT_GATE_MS = 3000; // najd\u0142u\u017cej tyle lista stan\u00f3w czeka ukryta na ustawienie sortowania
    const quantSortDone = new WeakSet();
    const quantSortState = new WeakMap(); // lista -> { last, tries }

    function isQuantListFromProduct(list) {
        if (Date.now() < quantSortUntil) return true;
        const root = list.querySelector('.o_breadcrumb .breadcrumb-item:first-child');
        const back = list.querySelector('.o_breadcrumb .o_back_button a');
        return !!(root && back && /^\s*Produkty\s*$/.test(root.textContent) && /view_type=form/.test(back.getAttribute('href') || ''));
    }

    function scanQuantSort() {
        const lists = document.querySelectorAll('.o_inventory_report_list_view');
        if (!lists.length) {
            quantListDone = false; // opuszczono list\u0119 - kolejne wej\u015bcie ustawia filtr i sortowanie od nowa
            return;
        }
        lists.forEach((list) => {
            if (quantSortDone.has(list)) return;
            if (!isQuantListFromProduct(list)) return;
            if (quantListDone) {
                // lista przemontowana w trakcie tej samej wizyty (np. po zmianie sortowania) - nic nie wymuszamy
                quantSortDone.add(list);
                setReady(list, true);
                return;
            }
            const table = list.querySelector('table.o_list_table');
            if (!table || !table.querySelector('tbody tr.o_data_row')) return;
            let th = null;
            for (const f of QUANT_SORT_FIELDS) {
                th = table.querySelector('thead th.o_column_sortable[data-name="' + f + '"]');
                if (th) break;
            }
            if (!th) return;
            const icon = th.querySelector('.o_list_sortable_icon');
            const asc = !!(icon && /fa-sort-(asc|up)\b/.test(icon.className));
            if (asc && th.classList.contains('table-active')) {
                markQuantDone(list);
                setReady(list, true); // filtr i sortowanie gotowe - ods\u0142aniamy list\u0119
                return;
            }
            let st = quantSortState.get(list);
            if (!st) quantSortState.set(list, (st = { last: 0, tries: 0 }));
            const now = Date.now();
            if (now - st.last < 700) return;
            if (st.tries >= 3) {
                markQuantDone(list);
                setReady(list, true);
                return;
            }
            st.last = now;
            st.tries++;
            th.click();
        });
    }

    function patchViewArch(text) {
        if (typeof text !== 'string' || !text.includes('arch')) return text;
        const wantQuantSort = Date.now() < quantSortUntil && text.includes('inventory_report_list');
        const wantQv = text.includes('inventory_report_list'); // Magazyn fizyczny: kolumna "Data przyj\u0119cia" (patchQvArch)
        if (!wantQuantSort && !wantQv && !X2MANY_LIMIT_FIELDS.some((f) => text.includes(f))) return text;
        let data;
        try {
            data = JSON.parse(text);
        } catch (e) {
            return text;
        }
        const views = data && data.result && data.result.views;
        if (!views || typeof views !== 'object') return text;
        let changed = false;
        for (const v of Object.values(views)) {
            if (!v || typeof v.arch !== 'string') continue;
            let arch = v.arch;
            for (const f of X2MANY_LIMIT_FIELDS) arch = addX2ManyLimit(arch, f, TARGET_LIMIT);
            if (wantQuantSort) arch = addQuantDefaultOrder(arch, data.result.models);
            if (wantQv) arch = patchQvSearchArch(patchQvArch(arch, data.result.models), data.result.models);
            if (arch !== v.arch) {
                v.arch = arch;
                changed = true;
            }
        }
        if (changed) console.info('[Odoo Pro] limit pozycji ustawiony w widoku:', TARGET_LIMIT);
        return changed ? JSON.stringify(data) : text;
    }

    // get_views listy stan\u00f3w otwartej z produktu: SUROWCE = jedyny domy\u015blny filtr od pierwszego renderu
    function patchQuantFavorite(text) {
        if (Date.now() >= quantSortUntil || typeof text !== 'string' || !text.includes(QUANT_DEFAULT_FAVORITE)) return text;
        if (!text.includes('\"filters\"')) return text;
        let data;
        try {
            data = JSON.parse(text);
        } catch (e) {
            return text;
        }
        const r = data && data.result;
        if (!r || !Array.isArray(r.filters) || !r.filters.some((f) => f && f.name === QUANT_DEFAULT_FAVORITE)) return text;
        let changed = false;
        for (const f of r.filters) {
            if (!f) continue;
            const want = f.name === QUANT_DEFAULT_FAVORITE;
            if (!!f.is_default !== want) {
                f.is_default = want;
                changed = true;
            }
            // Zapisany filtr niesie w\u0142asne sortowanie (po miejscu) i ono wygrywa z default_order widoku -
            // st\u0105d przeskok z miejsca na dat\u0119. Podmieniamy je na dat\u0119 wa\u017cno\u015bci rosn\u0105co.
            if (want) {
                const sortWanted = JSON.stringify([QUANT_SORT_FIELDS[0]]);
                if (f.sort !== sortWanted) {
                    f.sort = sortWanted;
                    changed = true;
                }
            }
        }
        return changed ? JSON.stringify(data) : text;
    }

    function patchPayload(text) {
        text = patchViewArch(text);
        text = patchQuantFavorite(text);
        text = relocReorder(text);
        text = relocDatesDesc(text);
        if (typeof text !== 'string' || !text.includes('Fluffy: ')) return text;
        let data;
        try {
            data = JSON.parse(text);
        } catch (e) {
            return text;
        }
        const r = data && data.result;
        if (!r || typeof r !== 'object' || Array.isArray(r)) return text;
        if (r.type === 'ir.actions.act_window') {
            lastActionName =
                r.res_model === 'stock.picking' && FAVORITE_TITLES.has(r.name) ? r.name : null;
            return text;
        }
        if (Array.isArray(r.filters) && lastActionName) {
            let changed = false;
            for (const f of r.filters) {
                if (!f || !FAVORITE_TITLES.has(f.name)) continue;
                const want = f.name === lastActionName;
                if (!!f.is_default !== want) {
                    f.is_default = want;
                    changed = true;
                }
            }
            if (changed) return JSON.stringify(data);
        }
        return text;
    }

    function isRpcUrl(u) {
        u = String(u || '');
        return u.includes('/web/action/load') || u.includes('/web/dataset/call_kw/');
    }

    (function installInterceptors() {
        // XMLHttpRequest (rpc Odoo)
        const XHR = XMLHttpRequest.prototype;
        const origOpen = XHR.open;
        const respGet = Object.getOwnPropertyDescriptor(XHR, 'response').get;
        const textGet = Object.getOwnPropertyDescriptor(XHR, 'responseText').get;

        function hookXhr(xhr) {
            if (xhr.__proHooked) return;
            xhr.__proHooked = true;
            let lastRaw, lastOut;
            const convert = (raw) => {
                if (raw === lastRaw) return lastOut;
                let out = raw;
                if (typeof raw === 'string') {
                    out = patchPayload(raw);
                } else if (raw && typeof raw === 'object') {
                    try {
                        const str = JSON.stringify(raw);
                        const patched = patchPayload(str);
                        if (patched !== str) out = JSON.parse(patched);
                    } catch (e) {
                        out = raw;
                    }
                }
                lastRaw = raw;
                lastOut = out;
                return out;
            };
            Object.defineProperty(xhr, 'response', {
                configurable: true,
                get() {
                    const raw = respGet.call(xhr);
                    return xhr.readyState === 4 ? convert(raw) : raw;
                },
            });
            Object.defineProperty(xhr, 'responseText', {
                configurable: true,
                get() {
                    const raw = textGet.call(xhr);
                    return xhr.readyState === 4 ? convert(raw) : raw;
                },
            });
        }

        XHR.open = function (method, url) {
            if (isRpcUrl(url)) hookXhr(this);
            return origOpen.apply(this, arguments);
        };

        // fetch (na wypadek, gdyby rpc u\u017cywa\u0142 fetch)
        const origFetch = window.fetch;
        window.fetch = function (input) {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            const p = origFetch.apply(this, arguments);
            if (!isRpcUrl(url)) return p;
            return p.then(async (res) => {
                try {
                    const text = await res.clone().text();
                    const out = patchPayload(text);
                    if (out === text) return res;
                    return new Response(out, {
                        status: res.status,
                        statusText: res.statusText,
                        headers: res.headers,
                    });
                } catch (e) {
                    return res;
                }
            });
        };
    })();

    function finishFavorite(scope, toggler, openedByUs) {
        document.body.classList.remove('o_pro_fav_applying');
        if (openedByUs && toggler && toggler.isConnected && toggler.getAttribute('aria-expanded') === 'true') {
            toggler.click();
        }
        // dajemy chwil\u0119 na prze\u0142adowanie listy po zmianie filtra
        setTimeout(() => {
            favPending.delete(scope);
            if (scope.isConnected) scan();
        }, 500);
    }

    function ensureDefaultFavorite() {
        document.querySelectorAll('.o_list_view.o_action').forEach((scope) => {
            if (favHandled.has(scope) || favPending.has(scope)) return;

            const crumb = scope.querySelector('.o_last_breadcrumb_item span');
            const toggler = scope.querySelector('.o_searchview_dropdown_toggler');
            if (!crumb || !toggler) return;

            let desired = crumb.textContent.trim();
            if (!desired) return;
            // lista stan\u00f3w otwarta z produktu: zabezpieczenie, gdyby filtr nie ustawi\u0142 si\u0119 w odpowiedzi serwera
            const isQuantList = scope.classList.contains('o_inventory_report_list_view') && isQuantListFromProduct(scope);
            if (isQuantList && quantListDone) {
                favHandled.add(scope); // ta wizyta jest ju\u017c ustawiona - nie przywracamy filtra po r\u0119cznych zmianach
                return;
            }
            if (isQuantList) desired = QUANT_DEFAULT_FAVORITE;
            if (!isQuantList && !FAVORITE_TITLES.has(desired)) {
                favHandled.add(scope); // inna lista - nic do ustawiania, mo\u017cna ods\u0142oni\u0107
                return;
            }

            const facetEls = [...scope.querySelectorAll('.o_searchview_facet .o_facet_value')];
            const facetTitles = facetEls.map((el) => (el.getAttribute('title') || el.textContent).trim());

            favHandled.add(scope);

            // w\u0142a\u015bciwy filtr ju\u017c aktywny
            if (facetTitles.includes(desired)) return;
            // s\u0105 inne, r\u0119czne filtry - nie ruszamy
            if (!isQuantList && facetTitles.length && !facetTitles.every((t) => FAVORITE_TITLES.has(t))) return;

            favPending.add(scope);
            setReady(scope, false);
            document.body.classList.add('o_pro_fav_applying');

            const alreadyOpen =
                toggler.getAttribute('aria-expanded') === 'true' &&
                document.querySelector('.o_favorite_item');
            if (!alreadyOpen) toggler.click();
            const openedByUs = !alreadyOpen;

            let tries = 0;
            const attempt = () => {
                if (!scope.isConnected) {
                    favPending.delete(scope);
                    document.body.classList.remove('o_pro_fav_applying');
                    return;
                }
                const item = [...document.querySelectorAll('.o_favorite_item')].find((el) => {
                    const t = el.querySelector('span[title]');
                    return t && t.getAttribute('title') === desired;
                });
                if (item) {
                    if (item.getAttribute('aria-checked') !== 'true') item.click();
                    finishFavorite(scope, toggler, openedByUs);
                    return;
                }
                if (++tries > 20) {
                    console.warn('[Odoo Pro] nie znaleziono ulubionego filtra:', desired);
                    finishFavorite(scope, toggler, openedByUs);
                    return;
                }
                setTimeout(attempt, 50);
            };
            setTimeout(attempt, 50);
        });
    }

    // Odczyt wartosci pola many2one (lokacja) z formularza - sluzy tylko do podgladu.
    function routeFieldText(groupEl, name) {
        const input = groupEl.querySelector(`[name="${name}"] input`);
        if (input) return input.value.trim();
        // tryb tylko do odczytu (np. zrealizowany transfer): pole jest linkiem / tekstem, bez <input>
        const ro = groupEl.querySelector(`[name="${name}"]`);
        return ro ? ro.textContent.trim() : '';
    }

    function syncRoutePreview(preview, groupEl) {
        const from = routeFieldText(groupEl, 'location_id');
        const to = routeFieldText(groupEl, 'location_dest_id');
        const fromEl = preview.querySelector('.o_pro_route_from');
        const toEl = preview.querySelector('.o_pro_route_to');
        if (fromEl.textContent !== from) fromEl.textContent = from;
        if (toEl.textContent !== to) toEl.textContent = to;
    }

    function setupCollapsible(groupEl, propsEl, sheet) {
        if (collapsibleHandled.has(groupEl)) return;
        const title = sheet.querySelector(':scope > .oe_title');
        const h1 = title && title.querySelector('h1');
        if (!h1) return;
        collapsibleHandled.add(groupEl);

        if (propsEl && propsEl.parentElement) {
            groupEl.parentElement.insertBefore(propsEl, groupEl.nextSibling);
        }

        // Podglad trasy pod numerem dokumentu (tylko odczyt)
        const preview = document.createElement('div');
        preview.className = 'o_pro_route_preview';
        preview.innerHTML =
            '<span class="o_pro_route_from"></span>' +
            '<i class="fa fa-long-arrow-right o_pro_route_arrow" aria-hidden="true"></i>' +
            '<span class="o_pro_route_to"></span>';
        title.insertAdjacentElement('afterend', preview);

        // Chevron w jednej linii z numerem dokumentu, po prawej stronie
        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'o_pro_toggle';
        toggleBtn.title = 'Szczeg\u00f3\u0142y';
        toggleBtn.setAttribute('aria-label', 'Szczeg\u00f3\u0142y');
        toggleBtn.setAttribute('aria-expanded', 'false');
        toggleBtn.innerHTML = '<i class="oi oi-chevron-down" aria-hidden="true"></i>';
        h1.appendChild(toggleBtn);

        groupEl.style.display = 'none';
        if (propsEl) propsEl.style.display = 'none';

        toggleBtn.addEventListener('click', () => {
            const isHidden = groupEl.style.display === 'none';
            groupEl.style.display = isHidden ? '' : 'none';
            if (propsEl) propsEl.style.display = isHidden ? '' : 'none';
            groupEl.toggleAttribute('data-pro-open', isHidden);
            if (propsEl) propsEl.toggleAttribute('data-pro-open', isHidden);
            toggleBtn.toggleAttribute('data-pro-open', isHidden);
            toggleBtn.setAttribute('aria-expanded', String(isHidden));
        });

        // Po edycji pola (wybor z listy, utrata fokusu) odswiez podglad
        groupEl.addEventListener('focusout', () => setTimeout(() => syncRoutePreview(preview, groupEl), 0));
        groupEl.addEventListener('change', () => syncRoutePreview(preview, groupEl));
    }

    function scanCollapsibles() {
        document.querySelectorAll('.o_form_sheet').forEach((sheet) => {
            const groupEl = sheet.querySelector(':scope > .o_group.row.align-items-start');
            if (!groupEl || !groupEl.querySelector('[name="picking_type_id"]')) return;

            const propsEl = sheet.querySelector(':scope > div[name="picking_properties"]');
            setupCollapsible(groupEl, propsEl, sheet);

            const preview = sheet.querySelector(':scope > .o_pro_route_preview');
            if (preview) syncRoutePreview(preview, groupEl);
        });
    }

    // ---- Podgl\u0105d zdj\u0119\u0107 w komentarzach / notatkach / aktywno\u015bciach ----
    // Pliki wstawione do tre\u015bci (np. notatka aktywno\u015bci "Potwierdzenie") Odoo pokazuje jako sam link (.o_file_box).
    // Dla obrazk\u00f3w dok\u0142adamy pod linkiem miniatur\u0119; klik otwiera powi\u0119kszenie (Esc / klik zamyka).
    const CI_IMG_RE = /\.(jpe?g|png|gif|webp|bmp|avif)\s*$/i;
    let ciBound = false;

    function ciUrl(href) {
        // bez "download=true", \u017ceby przegl\u0105darka pokaza\u0142a obraz zamiast pobiera\u0107
        return href
            .replace(/([?&])download=true&?/, '$1')
            .replace(/[?&]$/, '');
    }

    function scanChatterImages() {
        if (!ciBound) {
            ciBound = true;
            document.addEventListener('click', ciOnClick, true);
            document.addEventListener('keydown', (ev) => {
                if (ev.key !== 'Escape') return;
                const lb = document.querySelector('.o_pro_ci_lb');
                if (lb) {
                    ev.stopPropagation();
                    lb.remove();
                }
            }, true);
        }
        document.querySelectorAll('.o_file_box[data-attachment-id]').forEach((box) => {
            if (box.dataset.proCi) return;
            // edytor (pisanie notatki) - nie dok\u0142adamy nic do edytowanej tre\u015bci
            if (box.closest('[contenteditable="true"], .odoo-editor-editable, .o-mail-Composer')) return;
            const link = box.querySelector('a[href*="/web/content/"]');
            if (!link) return;
            const mime = (box.querySelector('.o_file_image') || {}).dataset;
            const isImg =
                (mime && /^image\//.test(mime.mimetype || '') && !/svg/.test(mime.mimetype)) ||
                CI_IMG_RE.test((link.textContent || '').trim());
            box.dataset.proCi = isImg ? '1' : '0';
            if (!isImg) return;
            const url = ciUrl(link.getAttribute('href'));
            const wrap = document.createElement('a');
            wrap.className = 'o_pro_ci';
            wrap.href = url;
            wrap.target = '_blank';
            wrap.rel = 'noopener';
            wrap.title = 'Kliknij, aby powi\u0119kszy\u0107';
            const img = document.createElement('img');
            img.loading = 'lazy';
            img.alt = (link.textContent || '').trim();
            img.src = url;
            wrap.appendChild(img);
            box.insertAdjacentElement('afterend', wrap);
        });
    }

    function ciOnClick(ev) {
        const t = ev.target;
        if (!t || !t.closest) return;
        const lb = t.closest('.o_pro_ci_lb');
        if (lb) {
            ev.stopPropagation();
            lb.remove();
            return;
        }
        const a = t.closest('a.o_pro_ci');
        if (!a) return;
        ev.preventDefault();
        ev.stopPropagation();
        const box = document.createElement('div');
        box.className = 'o_pro_ci_lb';
        const img = document.createElement('img');
        img.src = a.href;
        box.appendChild(img);
        document.body.appendChild(box);
    }

    // ---- "Skompletuj z" (lokacja - partia) w g\u0142\u00f3wnej tabeli ruch\u00f3w ----
    const PICKFROM_TTL = 10000;
    const pickFromCache = {
        pickingId: null, fetchedAt: 0, inFlight: false,
        byProduct: null, moves: null, isIncoming: false, code: '', state: '', version: 0,
    };

    function getPickingId() {
        const m = location.pathname.match(/\/(\d+)\/?$/);
        return m ? parseInt(m[1], 10) : null;
    }

    function pickLocation(line) {
        const src = line.location_id[1];
        if (src.startsWith('NAW/Zapasy/') && line.location_dest_id) {
            return line.location_dest_id[1];
        }
        return src;
    }

    // "2026-10-01 13:16:00" (UTC z serwera) -> "01.10.2026" (czas lokalny)
    function formatServerDate(s) {
        if (!s) return '';
        const d = new Date(String(s).replace(' ', 'T') + 'Z');
        if (isNaN(d.getTime())) return '';
        const p = (n) => String(n).padStart(2, '0');
        return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}`;
    }

    function fetchPickFrom(pickingId) {
        pickFromCache.inFlight = true;
        const version = pickFromCache.version;
        Promise.all([
            rpcSearchRead(
                'stock.move.line',
                [['picking_id', '=', pickingId]],
                [
                    'product_id', 'location_id', 'location_dest_id', 'lot_id', 'lot_name',
                    'move_id', 'expiration_date', 'quantity',
                ]
            ),
            rpcSearchRead(
                'stock.move',
                [['picking_id', '=', pickingId]],
                ['product_id', 'sequence']
            ),
            rpcSearchRead(
                'stock.picking',
                [['id', '=', pickingId]],
                ['picking_type_code', 'state']
            ),
        ])
            .then(([lines, moves, pickings]) => {
                // w mi\u0119dzyczasie u\u017cytkownik klikn\u0105\u0142 checkbox - ta odpowied\u017a jest ju\u017c nieaktualna
                if (version !== pickFromCache.version) {
                    pickFromCache.inFlight = false;
                    pickFromCache.fetchedAt = 0;
                    setTimeout(scan, 50);
                    return;
                }
                pickFromCache.isIncoming =
                    !!(pickings && pickings[0] && pickings[0].picking_type_code === 'incoming');
                pickFromCache.code = (pickings && pickings[0] && pickings[0].picking_type_code) || '';
                pickFromCache.state = (pickings && pickings[0] && pickings[0].state) || '';
                if (pickFromCache.isIncoming && lines.some((l) => l.move_id)) {
                    // domy\u015blnie nowe partie id\u0105 na kwarantann\u0119 - po zmianie pobieramy dane jeszcze raz
                    impAutoQuarantine(lines).then((changed) => {
                        if (!changed) return;
                        pickFromCache.version++;
                        pickFromCache.fetchedAt = 0;
                    });
                }
                // pid -> Map(nazwa partii -> [lokacje \u017ar\u00f3d\u0142owe])  (tabela PC)
                const byProduct = new Map();
                // move id -> [{lot, exp, loc}]  (kolumny w przyj\u0119ciach)
                const recvByMove = new Map();
                // move id -> [{id, dest}]  (k\u0142\u00f3dka kwarantanny)
                const linesByMove = new Map();
                const addLot = (map, key, lot, loc) => {
                    if (!map.has(key)) map.set(key, new Map());
                    const lots = map.get(key);
                    if (!lots.has(lot)) lots.set(lot, []);
                    const locs = lots.get(lot);
                    if (!locs.includes(loc)) locs.push(loc);
                };
                for (const l of lines) {
                    if (l.move_id) {
                        const lotName = l.lot_id ? l.lot_id[1] : (l.lot_name || '');
                        const dest = l.location_dest_id ? l.location_dest_id[1] : '';
                        if (!linesByMove.has(l.move_id[0])) linesByMove.set(l.move_id[0], []);
                        linesByMove.get(l.move_id[0]).push({ id: l.id, dest });
                        if (!recvByMove.has(l.move_id[0])) recvByMove.set(l.move_id[0], []);
                        recvByMove.get(l.move_id[0]).push({
                            lot: lotName,
                            exp: formatServerDate(l.expiration_date),
                            loc: dest,
                            qty: l.quantity ? formatQty(l.quantity) : '',
                        });
                    }
                    if (!l.product_id || !l.location_id || !l.lot_id) continue;
                    const loc = pickLocation(l);
                    addLot(byProduct, l.product_id[0], l.lot_id[1], loc);
                }
                pickFromCache.pickingId = pickingId;
                pickFromCache.byProduct = byProduct;
                pickFromCache.isIncoming =
                    !!(pickings && pickings[0] && pickings[0].picking_type_code === 'incoming');
                pickFromCache.code = (pickings && pickings[0] && pickings[0].picking_type_code) || '';
                // kolejno\u015b\u0107 jak w widoku (stock.move: sequence, id)
                pickFromCache.moves = moves
                    .filter((m) => m.product_id)
                    .map((m) => ({
                        id: m.id,
                        productId: m.product_id[0],
                        name: m.product_id[1],
                        recv: recvByMove.get(m.id) || [],
                        lines: linesByMove.get(m.id) || [],
                    }));
                pickFromCache.state = (pickings && pickings[0] && pickings[0].state) || '';
                pickFromCache.fetchedAt = Date.now();
                pickFromCache.inFlight = false;
                renderPickFrom();
                renderReceiptColumns();
                renderQuarLocks();
                renderMoveTotals();
            })
            .catch((e) => {
                console.warn('[Odoo Pro] pick-from fetch failed', e);
                pickFromCache.pickingId = pickingId;
                pickFromCache.fetchedAt = Date.now();
                pickFromCache.inFlight = false;
            });
    }

    // WH/Zapasy/S/S-5-4-1 -> 5-4-1 (inne lokacje bez zmian)
    function shortLocation(name) {
        const m = name.match(/\/S-([^/]+)$/);
        return m ? m[1] : name;
    }

    function renderPickFrom() {
        const data = pickFromCache.byProduct;
        if (!data) return;
        document
            .querySelectorAll('div[name="move_ids"].o_field_stock_move_one2many tbody tr.o_data_row')
            .forEach((row) => {
                const link = row.querySelector('td[name="product_id"] a[href*="/product.product/"]');
                const lotCell = row.querySelector('td[name="lot_ids"]');
                if (!link || !lotCell) return;
                const m = link.getAttribute('href').match(/product\.product\/(\d+)/);
                if (!m) return;
                const lots = data.get(parseInt(m[1], 10));
                if (!lots) return;

                lotCell.querySelectorAll('.o_tag').forEach((tag) => {
                    // aria-label zawiera oryginaln\u0105 nazw\u0119 partii (nie jest przez nas zmieniany)
                    const lot = tag.getAttribute('aria-label');
                    const locs = lots.get(lot);
                    if (!locs) return;
                    const text = tag.querySelector('.o_tag_badge_text');
                    if (!text) return;
                    const full = `${locs.map(shortLocation).join(', ')} - ${lot}`;
                    if (text.textContent !== full) text.textContent = full;
                    if (tag.getAttribute('data-tooltip') !== full) tag.setAttribute('data-tooltip', full);
                });
            });
    }

    function scanPickFrom() {
        if (!document.querySelector('div[name="move_ids"].o_field_stock_move_one2many')) return;
        const pickingId = getPickingId();
        if (!pickingId) return;
        const stale =
            pickFromCache.pickingId !== pickingId ||
            Date.now() - pickFromCache.fetchedAt > PICKFROM_TTL;
        if (stale && !pickFromCache.inFlight) {
            if (pickFromCache.pickingId !== pickingId) {
                pickFromCache.byProduct = null;
                pickFromCache.moves = null;
                pickFromCache.isIncoming = false;
                pickFromCache.code = '';
            }
            fetchPickFrom(pickingId);
        }
        renderPickFrom();
        renderReceiptColumns();
        renderQuarLocks();
        renderMoveTotals();
        scanRecipeImport();
    }

    // Kolumny ukryte w CSS (musi si\u0119 zgadza\u0107 z regu\u0142ami display:none wy\u017cej)

    // ---- Wydania / wewn\u0119trzne: wiersz sum (Popyt, Ilo\u015b\u0107) w stopce tabeli ruch\u00f3w ----
    function parseQty(s) {
        const v = parseFloat(String(s).replace(/[\s\u00a0\u202f]/g, '').replace(',', '.'));
        return isNaN(v) ? null : v;
    }

    function formatQty(v) {
        // zaokr\u0105glenie eliminuje artefakty typu 23.599999999999998
        const r = Math.round(v * 1000) / 1000;
        return r.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 3 });
    }

    // Format do wpisania w pole (przecinek dziesi\u0119tny, bez separatora tysi\u0119cy)
    function formatQtyInput(v) {
        const r = Math.round(v * 1000) / 1000;
        return r.toLocaleString('pl-PL', {
            minimumFractionDigits: 2,
            maximumFractionDigits: 3,
            useGrouping: false,
        });
    }

    function renderMoveTotals() {
        const tables = document.querySelectorAll(
            'div[name="move_ids"].o_field_stock_move_one2many table.o_list_table'
        );
        tables.forEach((table) => {
            const existing = table.querySelector('tfoot tr.o_pro_totals_row');
            const remove = () => { if (existing) existing.remove(); };

            // Przyj\u0119cia maj\u0105 w\u0142asny uk\u0142ad kolumn - sum tam nie dodajemy.
            // Czekamy te\u017c, a\u017c znany b\u0119dzie typ operacji (\u017ceby nie mign\u0119\u0142o na przyj\u0119ciach).
            // Typ operacji znamy z RPC; zanim dotrze, korzystamy z paska statusu (dla przyj\u0119\u0107 jest ukryty
            // przez Odoo i nie ma go w DOM), dzi\u0119ki czemu wiersz sum pojawia si\u0119 od razu, bez przeskoku uk\u0142adu.
            const typeKnown = !!pickFromCache.moves && pickFromCache.pickingId === getPickingId();
            const hasStatusbar = !!document.querySelector(
                '.o_form_view.o_action div[name="state"].o_field_statusbar'
            );
            if (
                table.classList.contains('o_pro_recv_table') ||
                (typeKnown ? pickFromCache.isIncoming : !hasStatusbar)
            ) {
                remove();
                return;
            }

            const tfoot = table.querySelector('tfoot');
            const ths = [...table.querySelectorAll('thead th')];
            if (!tfoot || !ths.length) {
                remove();
                return;
            }
            const idx = (name) => ths.findIndex((th) => th.dataset.name === name);
            const demandIdx = idx('product_uom_qty');
            const qtyIdx = idx('quantity');
            const uomIdx = idx('product_uom');
            const productIdx = idx('product_id');
            if (demandIdx < 0 && qtyIdx < 0) {
                remove();
                return;
            }

            // sumy z widocznych wierszy; osobno dla ka\u017cdej jednostki
            const demand = new Map(); // jednostka -> suma
            const qty = new Map();
            let rows = 0;
            table.querySelectorAll('tbody tr.o_data_row').forEach((row) => {
                const cellVal = (name) => {
                    // widok z pozycjami pod wierszem: suma ilo\u015bci z naszych (zawsze aktualnych) danych
                    if (name === 'quantity' && row.dataset.proQty !== undefined) return parseQty(row.dataset.proQty);
                    if (name === 'product_uom_qty' && row.dataset.proDemand !== undefined) return parseQty(row.dataset.proDemand);
                    const td = row.querySelector(`td[name="${name}"]`);
                    if (!td) return null;
                    const inp = td.querySelector('input');
                    return parseQty(inp ? inp.value : td.textContent);
                };
                const uomTd = row.querySelector('td[name="product_uom"]');
                const unit = uomTd ? uomTd.textContent.trim() : '';
                const d = cellVal('product_uom_qty');
                const q = cellVal('quantity');
                rows++;
                if (d !== null) demand.set(unit, (demand.get(unit) || 0) + d);
                if (q !== null) qty.set(unit, (qty.get(unit) || 0) + q);
            });

            if (!rows) {
                remove();
                return;
            }

            const fmt = (map) =>
                [...map]
                    .map(([unit, v]) => (unit && map.size > 1 ? `${formatQty(v)} ${unit}` : formatQty(v)))
                    .join(' + ');
            const demandTxt = fmt(demand);
            const qtyTxt = fmt(qty);
            // jedna jednostka -> pokazujemy j\u0105 w kolumnie "Jednostka"
            const unitTxt = demand.size === 1 || qty.size === 1
                ? [...(demand.size ? demand : qty).keys()][0]
                : '';
            const sig = `${ths.length}|${demandIdx}|${qtyIdx}|${demandTxt}|${qtyTxt}|${unitTxt}`;

            if (existing && existing.dataset.sig === sig && existing.parentElement === tfoot) return;
            remove();

            const tr = document.createElement('tr');
            tr.className = 'o_pro_totals_row';
            tr.dataset.sig = sig;
            ths.forEach((th, i) => {
                const td = document.createElement('td');
                td.className = 'w-print-auto';
                if (i === productIdx || (productIdx < 0 && i === 0)) {
                    td.textContent = 'Razem';
                } else if (i === demandIdx) {
                    td.className += ' o_pro_total_num';
                    td.textContent = demandTxt;
                } else if (i === qtyIdx) {
                    td.className += ' o_pro_total_num';
                    td.textContent = qtyTxt;
                } else if (i === uomIdx) {
                    td.textContent = demand.size > 1 || qty.size > 1 ? '' : unitTxt;
                }
                tr.appendChild(td);
            });
            tfoot.insertBefore(tr, tfoot.firstChild);
        });
    }

    // ---- Przyj\u0119cia: dodatkowe kolumny Partia / Data wa\u017cno\u015bci / Miejsce w tabeli ruch\u00f3w ----
    const RECV_COLS = [
        { key: 'lot', label: 'Partia', width: 120 },
        { key: 'exp', label: 'Data wa\u017cn.', width: 100 },
        { key: 'loc', label: 'Miejsce', width: 90 },
        { key: 'qty', label: 'Ilo\u015b\u0107/partia', width: 90 },
    ];

    // WH/Zapasy/S/S-1-1-1 -> 1-1-1;  WH/Zapasy (k)/S (k)/S-1-1-1 (kwarantanna) -> 1-1-1 (k)
    function recvShortLoc(name) {
        const m = /\/S-([^/]+?) \(kwarantanna\)$/.exec(name);
        return m ? `${m[1]} (k)` : shortLocation(name);
    }

    function renderReceiptColumns() {
        if (!pickFromCache.isIncoming || !pickFromCache.moves) return;
        const moves = pickFromCache.moves;

        document
            .querySelectorAll('div[name="move_ids"].o_field_stock_move_one2many table.o_list_table')
            .forEach((table) => {
                const headRow = table.querySelector('thead tr');
                if (!headRow) return;
                const btnTh = headRow.querySelector('th.o_list_button');
                if (!btnTh) return;

                table.classList.add('o_pro_recv_table');
                if (!headRow.querySelector('th.o_pro_recv_th')) {
                    RECV_COLS.forEach((c) => {
                        const th = document.createElement('th');
                        th.className = 'align-middle o_pro_recv_th';
                        th.dataset.proCol = c.key;
                        th.textContent = c.label;
                        headRow.insertBefore(th, btnTh);
                    });
                }

                const seen = new Map(); // id produktu -> ile wierszy ju\u017c dopasowano
                table.querySelectorAll('tbody tr.o_data_row').forEach((row) => {
                    const btnTd = row.querySelector('td.o_list_button');
                    if (!btnTd) return;

                    const link = row.querySelector('td[name="product_id"] a[href*="/product.product/"]');
                    const pm = link && link.getAttribute('href').match(/product\.product\/(\d+)/);
                    let recv = [];
                    if (pm) {
                        const pid = parseInt(pm[1], 10);
                        const idx = seen.get(pid) || 0;
                        seen.set(pid, idx + 1);
                        const move = moves.filter((m) => m.productId === pid)[idx];
                        if (move) recv = move.recv;
                    }

                    const sig = JSON.stringify(recv);
                    const existing = row.querySelectorAll('td.o_pro_recv_td');
                    if (existing.length === RECV_COLS.length && existing[0].dataset.sig === sig) return;
                    existing.forEach((td) => td.remove());

                    RECV_COLS.forEach((c) => {
                        const td = document.createElement('td');
                        td.className = 'o_data_cell o_pro_recv_td';
                        td.dataset.proCol = c.key;
                        td.dataset.sig = sig;
                        const fulls = [];
                        recv.forEach((r) => {
                            const full = r[c.key] || '';
                            const shown = c.key === 'loc' && full ? recvShortLoc(full) : full;
                            const div = document.createElement('div');
                            div.textContent = shown;
                            if (full) div.title = full;
                            td.appendChild(div);
                            fulls.push(full);
                        });
                        row.insertBefore(td, btnTd);
                    });
                });

                // colspany wierszy pomocniczych ("Dodaj produkt", stopka) musz\u0105 obj\u0105\u0107 nowe kolumny
                table.querySelectorAll('tbody td[colspan], tfoot td[colspan]').forEach((td) => {
                    if (!td.dataset.proBase) td.dataset.proBase = String(td.colSpan);
                    const want = parseInt(td.dataset.proBase, 10) + RECV_COLS.length - 1;
                    if (td.colSpan !== want) td.colSpan = want;
                });
            });
    }

    // ---- Przyj\u0119cia: zabezpieczenie przed gubieniem linii (palet) przy "Zatwierd\u017a" ----
    // Rdze\u0144 Odoo (stock.move._action_done) przy zatwierdzaniu KASUJE linie bez znacznika "picked",
    // je\u015bli w tym samym ruchu cho\u0107 jedna linia jest "picked". Efekt: dwie palety tego samego surowca
    // zamieniaj\u0105 si\u0119 w jedn\u0105. Przed zatwierdzeniem przyj\u0119cia ujednolicamy znacznik w obr\u0119bie ruchu.
    let validateGuardBusy = false;

    async function fixMixedPickedLines(pickingId) {
        const pk = await rpcSearchRead('stock.picking', [['id', '=', pickingId]], ['picking_type_code']);
        if (!pk[0] || pk[0].picking_type_code !== 'incoming') return 0;
        const lines = await rpcSearchRead(
            'stock.move.line',
            [['picking_id', '=', pickingId]],
            ['move_id', 'picked', 'quantity']
        );
        const byMove = new Map();
        for (const l of lines) {
            if (!l.move_id) continue;
            const mid = l.move_id[0];
            if (!byMove.has(mid)) byMove.set(mid, []);
            byMove.get(mid).push(l);
        }
        const fixIds = [];
        for (const ls of byMove.values()) {
            if (!ls.some((l) => l.picked)) continue; // nic nie zaznaczone -> Odoo samo zaznaczy wszystko
            ls.forEach((l) => { if (!l.picked && l.quantity > 0) fixIds.push(l.id); });
        }
        if (fixIds.length) {
            await rpcWrite('stock.move.line', fixIds, { picked: true });
            console.info('[Odoo Pro] przed zatwierdzeniem oznaczono linie jako skompletowane:', fixIds.length);
        }
        return fixIds.length;
    }

    document.addEventListener(
        'click',
        (ev) => {
            const btn = ev.target && ev.target.closest && ev.target.closest('button[name="button_validate"]');
            if (!btn || btn.__proValidatePass) return;
            const pickingId = getPickingId();
            if (!pickingId || !document.querySelector('div[name="move_ids"].o_field_stock_move_one2many')) return;
            ev.preventDefault();
            ev.stopImmediatePropagation();
            if (validateGuardBusy) return;
            validateGuardBusy = true;
            fixMixedPickedLines(pickingId)
                .catch((e) => console.warn('[Odoo Pro] kontrola przed zatwierdzeniem nieudana', e))
                .finally(() => {
                    validateGuardBusy = false;
                    pickFromCache.fetchedAt = 0;
                    btn.__proValidatePass = true;
                    try { btn.click(); } finally { btn.__proValidatePass = false; }
                });
        },
        true
    );

    const MODAL_HIDDEN_COLS = new Set(['result_package_id', 'removal_date', 'owner_id']);
    const INVENTORY_HIDDEN_COLS = new Set(['package_id', 'removal_date', 'owner_id']);

    // ---- Modal "Szczeg\u00f3\u0142owe operacje": korekta colspan\u00f3w po ukryciu kolumn ----
    function fixModalTables() {
        document
            .querySelectorAll('.modal .o_field_sml_x2_many table.o_list_table')
            .forEach((table) => {
                const ths = [...table.querySelectorAll('thead th')].filter(
                    (th) => !MODAL_HIDDEN_COLS.has(th.dataset.name)
                );
                const visible = ths.length;
                if (!visible) return;
                const qtyIdx = ths.findIndex((th) => th.dataset.name === 'quantity');

                table.querySelectorAll('tbody td[colspan]').forEach((td) => {
                    if (td.colSpan !== visible) td.colSpan = visible;
                });

                const footFirst = table.querySelector('tfoot td[colspan]');
                if (footFirst && qtyIdx > 0 && footFirst.colSpan !== qtyIdx) {
                    footFirst.colSpan = qtyIdx;
                }
            });
    }

    // ---- Lista stan\u00f3w magazynowych: colspan stopki po ukryciu kolumn ----
    function fixInventoryFooter() {
        document
            .querySelectorAll('.o_inventory_report_list_view table.o_list_table')
            .forEach((table) => {
                const ths = [...table.querySelectorAll('thead th')].filter(
                    (th) => !INVENTORY_HIDDEN_COLS.has(th.dataset.name)
                );
                const idx = ths.findIndex((th) => th.classList.contains('o_list_number_th'));
                const footFirst = table.querySelector('tfoot td[colspan]');
                if (footFirst && idx > 0 && footFirst.colSpan !== idx) {
                    footFirst.colSpan = idx;
                }
            });
    }

    // ---- Lista stan\u00f3w magazynowych: ukryj kod w nawiasie przy produkcie ----
    function stripProductCode() {
        document
            .querySelectorAll('.o_inventory_report_list_view td[name="product_id"] a.o_form_uri')
            .forEach((a) => {
                const node = a.firstChild;
                if (!node || node.nodeType !== Node.TEXT_NODE) return;
                const cleaned = node.nodeValue.replace(/^\s*\[[^\]]*\]\s*/, '');
                if (cleaned !== node.nodeValue) node.nodeValue = cleaned;
            });
    }

    // ---- Okno "Pozycja przesuni\u0119cia": "Zapisz i zamknij" -> "Zapisz" ----
    function fixMoveLineDialog() {
        document.querySelectorAll('.modal-content').forEach((mc) => {
            if (!mc.querySelector('.o_field_widget[name="result_package_id"]')) return;
            const btn = mc.querySelector('.modal-footer .o_form_button_save');
            if (!btn) return;
            const node = [...btn.childNodes].find(
                (n) => n.nodeType === Node.TEXT_NODE && n.nodeValue.includes('Zapisz i zamknij')
            );
            if (node) node.nodeValue = node.nodeValue.replace('Zapisz i zamknij', 'Zapisz');
        });
    }

    // ---- Data wa\u017cno\u015bci: "7 kwi 2027, 00:00" / "30 wrz" -> "07.04.2027" / "30.09.<bie\u017c\u0105cy rok>" ----
    const PL_MONTHS = {
        sty: 1, lut: 2, mar: 3, kwi: 4, maj: 5, cze: 6,
        lip: 7, sie: 8, wrz: 9, pa\u017a: 10, paz: 10, lis: 11, gru: 12,
    };
    const DATE_RE = /^\s*(\d{1,2})\s+([^\s\d,.]+)\.?(?:\s+(\d{4}))?(?:,?\s*\d{1,2}:\d{2}(?::\d{2})?)?\s*$/;

    function formatPlDate(text) {
        const m = text.match(DATE_RE);
        if (!m) return null;
        const month = PL_MONTHS[m[2].toLowerCase().slice(0, 3)];
        if (!month) return null;
        const year = m[3] || String(new Date().getFullYear());
        return `${m[1].padStart(2, '0')}.${String(month).padStart(2, '0')}.${year}`;
    }

    function formatExpirationDates() {
        document.querySelectorAll('td[name="expiration_date"], td[name="in_date"]').forEach((td) => {
            const walker = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
            let node;
            while ((node = walker.nextNode())) {
                const formatted = formatPlDate(node.nodeValue);
                if (formatted && formatted !== node.nodeValue) node.nodeValue = formatted;
            }
        });
    }

    // ---- Przegl\u0105d zasob\u00f3w: tylko kafelki "Przyj\u0119cia" i "Wewn\u0119trzne" z magazynu Fluffy ----
    const DASHBOARD_ALLOWED = new Set(['Przyj\u0119cia|Fluffy', 'Wewn\u0119trzne|Fluffy']);

    function filterStockDashboard() {
        document
            .querySelectorAll('.o_stock_dashboard_kanban_view article.o_kanban_record')
            .forEach((rec) => {
                const title = rec.querySelector('span.fw-bold.fs-4');
                if (!title) return;
                const warehouse = rec.querySelector(':scope > div > span.d-block');
                const key = `${title.textContent.trim()}|${warehouse ? warehouse.textContent.trim() : ''}`;
                const show = DASHBOARD_ALLOWED.has(key);
                if (rec.hasAttribute('data-pro-show') !== show) {
                    if (show) rec.setAttribute('data-pro-show', '');
                    else rec.removeAttribute('data-pro-show');
                }
            });
    }

    // ---- Zapami\u0119tane sortowanie tabel w formularzach (x2many) ----
    const sortMemory = new Map(); // nazwa pola -> { col, dir }
    const sortState = new WeakMap(); // scope -> { last, tries }
    const sortFixing = new WeakSet();
    const sortUserTouch = new Map(); // nazwa pola -> czas ostatniego klikni\u0119cia u\u017cytkownika w nag\u0142\u00f3wek

    function readSort(table) {
        for (const th of table.querySelectorAll('thead th.o_column_sortable')) {
            const icon = th.querySelector('.o_list_sortable_icon');
            if (!icon) continue;
            const cls = icon.className;
            if (/fa-sort-(asc|up)\b/.test(cls)) return { col: th.dataset.name, dir: 'asc' };
            if (/fa-sort-(desc|down)\b/.test(cls)) return { col: th.dataset.name, dir: 'desc' };
        }
        return null;
    }

    // true = wiersze zgodne z sortowaniem, false = niezgodne, null = nie da si\u0119 sprawdzi\u0107
    function rowsMatch(table, sort) {
        const th = table.querySelector(`thead th[data-name="${sort.col}"]`);
        if (!th || !th.classList.contains('o_list_number_th')) return null;
        const vals = [...table.querySelectorAll(`tbody tr.o_data_row td[name="${sort.col}"]`)]
            .map((td) => parseFloat(td.textContent.replace(/\s/g, '').replace(',', '.')))
            .filter((v) => !isNaN(v));
        if (vals.length < 2) return null;
        for (let i = 1; i < vals.length; i++) {
            if (sort.dir === 'asc' ? vals[i] < vals[i - 1] : vals[i] > vals[i - 1]) return false;
        }
        return true;
    }

    function endSortFix(scope) {
        if (sortFixing.has(scope)) {
            sortFixing.delete(scope);
            setReady(scope, true);
        }
    }

    function keepX2ManySort() {
        document.querySelectorAll('.o_field_x2many').forEach((scope) => {
            const widget = scope.closest('.o_field_widget[name]');
            if (!widget) return;
            const field = widget.getAttribute('name');
            // u\u017cytkownik w\u0142a\u015bnie sam zmienia/wy\u0142\u0105cza sortowanie - nie przywracamy zapami\u0119tanego
            if (Date.now() - (sortUserTouch.get(field) || 0) < 1500) return;
            // aktywne nasze sortowanie po numerach seryjnych zmienia kolejno\u015b\u0107 wierszy w DOM -
            // nie traktujemy tego jako rozjazdu z sortowaniem Odoo
            if (field === 'move_ids' && lotSortDir) return;
            const table = scope.querySelector('table.o_list_table');
            if (!table || !table.querySelector('tbody tr.o_data_row')) return;

            let st = sortState.get(scope);
            if (!st) sortState.set(scope, (st = { last: 0, tries: 0 }));

            const current = readSort(table);
            const ok = current ? rowsMatch(table, current) : false;
            const wanted = sortMemory.get(field);

            if (current && ok !== false && (!wanted || (current.col === wanted.col && current.dir === wanted.dir) || Date.now() - st.last > 1500)) {
                sortMemory.set(field, current);
                st.tries = 0;
                endSortFix(scope);
                return;
            }
            if (!wanted) return;

            const now = Date.now();
            if (now - st.last < 600) return;
            if (now - st.last > 6000) st.tries = 0;
            if (st.tries >= 4) {
                endSortFix(scope);
                return;
            }
            const th = table.querySelector(`thead th.o_column_sortable[data-name="${wanted.col}"]`);
            if (!th) return;

            if (!sortFixing.has(scope)) {
                sortFixing.add(scope);
                setReady(scope, false);
                setTimeout(() => endSortFix(scope), 3000);
            }
            st.last = now;
            st.tries++;
            th.click();
        });
    }

    // ---- Okno "Szczeg\u00f3\u0142owe operacje": checkbox "Skompletowano" (stock.move.picked) ----
    const dialogInflight = new WeakSet();
    const dialogFailed = new WeakSet();

    function scanMoveDialogs() {
        document.querySelectorAll('.modal-content').forEach((mc) => {
            if (!mc.querySelector('div[name="move_line_ids"]')) return;
            if (mc.querySelector('.o_pro_dialog_picked')) return;
            if (dialogInflight.has(mc) || dialogFailed.has(mc)) return;
            const link = mc.querySelector('div[name="product_id"] a[href*="/product.product/"]');
            const host = mc.querySelector('.o_form_renderer .o_group > .o_inner_group:last-child');
            const pickingId = getPickingId();
            if (!link || !host || !pickingId) return;
            const pm = link.getAttribute('href').match(/product\.product\/(\d+)/);
            if (!pm) return;
            const productId = parseInt(pm[1], 10);
            const demandEl = mc.querySelector('div[name="product_uom_qty"]');
            const demand = demandEl
                ? parseFloat(demandEl.textContent.replace(/\s/g, '').replace(',', '.'))
                : NaN;

            dialogInflight.add(mc);
            rpcSearchRead(
                'stock.move',
                [['picking_id', '=', pickingId], ['product_id', '=', productId]],
                ['picked', 'product_uom_qty']
            )
                .then((moves) => {
                    dialogInflight.delete(mc);
                    if (!moves.length || !mc.isConnected || mc.querySelector('.o_pro_dialog_picked')) {
                        if (!moves.length) dialogFailed.add(mc);
                        return;
                    }
                    const move =
                        (moves.length > 1 &&
                            moves.find((m) => Math.abs(m.product_uom_qty - demand) < 1e-6)) ||
                        moves[0];
                    const target = mc.querySelector('.o_form_renderer .o_group > .o_inner_group:last-child');
                    if (!target) return;

                    const wrap = document.createElement('div');
                    wrap.className = 'o_pro_dialog_picked';
                    const cb = document.createElement('input');
                    cb.type = 'checkbox';
                    cb.className = 'form-check-input';
                    cb.checked = !!move.picked;
                    const label = document.createElement('span');
                    label.className = 'fw-bold';
                    label.textContent = 'Skompletowano';
                    wrap.append(cb, label);
                    cb.addEventListener('click', (ev) => ev.stopPropagation());
                    cb.addEventListener('change', async () => {
                        if (wrap.classList.contains('o_pro_busy')) return;
                        wrap.classList.add('o_pro_busy');
                        const next = cb.checked;
                        let ok = false;
                        pickFromCache.version++;
                        try {
                            await rpcWrite('stock.move', [move.id], { picked: next });
                            move.picked = next;
                            ok = true;
                        } catch (e) {
                            console.warn('[Odoo Pro] zapis "skompletowano" nieudany', e);
                            cb.checked = !next;
                        }
                        pickFromCache.fetchedAt = 0;
                        wrap.classList.remove('o_pro_busy');
                        // Po udanej zmianie zapisujemy te\u017c szczeg\u00f3\u0142y okna (jak klikni\u0119cie "Zapisz").
                        if (ok) {
                            const saveBtn = mc.querySelector('.modal-footer .o_form_button_save');
                            if (saveBtn) {
                                setTimeout(() => {
                                    if (saveBtn.isConnected && !saveBtn.disabled) saveBtn.click();
                                }, 50);
                            }
                        }
                    });
                    target.appendChild(wrap);
                })
                .catch((e) => {
                    dialogInflight.delete(mc);
                    dialogFailed.add(mc);
                    console.warn('[Odoo Pro] nie uda\u0142o si\u0119 pobra\u0107 ruchu', e);
                });
        });
    }

    // ---- Okno "Szczeg\u00f3\u0142owe operacje": przycisk "Max" obok kosza ----
    // Wpisuje w pole "Ilo\u015b\u0107" ca\u0142y stan danej partii z danego miejsca ("Skompletuj z").
    // Tooltip po najechaniu pokazuje stan i ilo\u015b\u0107 woln\u0105 (niezarezerwowan\u0105).
    const maxState = new WeakMap(); // modal -> { productId, quants, loading, failed, rows }

    function loadMaxQuants(mc, st) {
        if (st.loading) return st.loading;
        st.loading = rpcSearchRead(
            'stock.quant',
            [
                ['product_id', '=', st.productId],
                ['location_id.usage', '=', 'internal'],
                ['quantity', '>', 0],
            ],
            ['location_id', 'lot_id', 'quantity', 'reserved_quantity', 'product_uom_id']
        )
            .then((list) => {
                st.quants = list.map((q) => {
                    const loc = q.location_id ? q.location_id[1] : '';
                    const lot = q.lot_id ? q.lot_id[1] : '';
                    return {
                        key: lot ? `${loc} - ${lot}` : loc,
                        loc,
                        lot,
                        quantity: q.quantity,
                        reserved: q.reserved_quantity || 0,
                        unit: q.product_uom_id ? q.product_uom_id[1] : '',
                    };
                });
            })
            .catch((e) => {
                st.failed = true;
                console.warn('[Odoo Pro] nie uda\u0142o si\u0119 pobra\u0107 stan\u00f3w (Max)', e);
            })
            .finally(() => {
                st.loading = null;
                if (mc.isConnected) scanMaxButtons();
            });
        return st.loading;
    }

    async function applyMax(mc, st, rowId, btn) {
        if (btn.classList.contains('o_pro_busy')) return;
        btn.classList.add('o_pro_busy');
        try {
            const key = btn.dataset.key;
            // \u015bwie\u017cy stan tu\u017c przed wpisaniem
            await loadMaxQuants(mc, st);
            const quant = st.quants && st.quants.find((q) => q.key === key);
            if (!quant) return;

            const sel = `tr.o_data_row[data-id="${CSS.escape(rowId)}"]`;
            let input = null;
            for (let i = 0; i < 30 && !input; i++) {
                const row = document.querySelector(sel);
                if (!row) return;
                const td = row.querySelector('td[name="quantity"]');
                if (!td) return;
                input = td.querySelector('input');
                if (!input) {
                    // klik w kom\u00f3rk\u0119 prze\u0142\u0105cza wiersz w tryb edycji
                    if (i === 0 || i === 12) td.click();
                    await sleep(50);
                }
            }
            if (!input) return;

            input.focus();
            input.select();
            nativeInputValueSetter.call(input, formatQtyInput(quant.quantity));
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
        } catch (e) {
            console.warn('[Odoo Pro] Max nieudany', e);
        } finally {
            btn.classList.remove('o_pro_busy');
        }
    }

    function renderMaxButton(mc, st, row) {
        const rm = row.querySelector('td.o_list_record_remove');
        if (!rm) return;
        const rowId = row.dataset.id;
        if (!rowId) return;

        // kt\u00f3r\u0105 palet\u0119 (miejsce - partia) wiersz bierze
        const cell = row.querySelector('td[name="quant_id"]');
        const span = cell && cell.querySelector('span[data-tooltip], span.text-truncate');
        const txt = span ? span.textContent.trim() : '';
        let key = null;
        if (txt) {
            const found = st.quants.find((q) => q.key === txt);
            if (found) {
                key = found.key;
                st.rows.set(rowId, key);
            }
        } else if (st.rows.has(rowId)) {
            // wiersz w trybie edycji - pole "Skompletuj z" nie jest tekstem, korzystamy z zapami\u0119tanej palety
            key = st.rows.get(rowId);
        }

        let btn = rm.querySelector('.o_pro_max_btn');
        const quant = key && st.quants.find((q) => q.key === key);
        if (!quant) {
            if (btn) btn.remove();
            return;
        }

        // jednostka wiersza inna ni\u017c jednostka magazynowa - nie zgadujemy przeliczenia
        const uomTd = row.querySelector('td[name="product_uom_id"]');
        const rowUnit = uomTd ? uomTd.textContent.trim() : '';
        if (rowUnit && quant.unit && rowUnit !== quant.unit) {
            if (btn) btn.remove();
            return;
        }

        const free = Math.max(0, quant.quantity - quant.reserved);
        const tip = `Na stanie: ${formatQty(quant.quantity)} ${quant.unit} (wolne: ${formatQty(free)})`;

        if (!btn) {
            btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'o_pro_max_btn';
            btn.textContent = 'MAX';
            btn.tabIndex = -1;
            btn.setAttribute('aria-label', 'Wpisz ca\u0142\u0105 ilo\u015b\u0107 z tego miejsca');
            btn.addEventListener('click', (ev) => {
                // nie usuwaj wiersza i nie otwieraj edycji kom\u00f3rki pod spodem
                ev.preventDefault();
                ev.stopPropagation();
                ev.stopImmediatePropagation();
                applyMax(mc, st, rowId, btn);
            });
            rm.insertBefore(btn, rm.firstChild);
        }
        if (btn.dataset.key !== key) btn.dataset.key = key;
        if (btn.getAttribute('data-tooltip') !== tip) btn.setAttribute('data-tooltip', tip);
    }

    // ---- Okno "Szczeg\u00f3\u0142owe operacje": przycisk poprzedniej lokalizacji partii (obok MAX) ----
    // Pokazuje, gdzie surowiec le\u017cy w magazynie (stany poza nawa\u017calni\u0105) oraz gdzie
    // by\u0142a poprzednio dana partia przed przeniesieniem do nawa\u017calni (NAW).
    const isNaw = (name) => /^NAW\//.test(name || '');

    function whereLotsFromRows(mc, st) {
        const lots = new Set();
        let hasNaw = false;
        mc.querySelectorAll('div[name="move_line_ids"] tbody tr.o_data_row').forEach((row) => {
            const cell = row.querySelector('td[name="quant_id"]');
            const span = cell && cell.querySelector('span[data-tooltip], span.text-truncate');
            let txt = span ? span.textContent.trim() : '';
            if (!txt && st.rows.has(row.dataset.id)) txt = st.rows.get(row.dataset.id);
            if (!isNaw(txt)) return;
            hasNaw = true;
            const i = txt.indexOf(' - ');
            if (i >= 0) lots.add(txt.slice(i + 3).trim());
        });
        return { hasNaw, lots: [...lots].sort() };
    }

    // Sk\u0105d bierzemy poprzedni\u0105 lokalizacj\u0119 partii:
    // 1) je\u015bli transfer ma "Dokument \u017ar\u00f3d\u0142owy" - z ruch\u00f3w tego dokumentu (miejsce \u017ar\u00f3d\u0142owe),
    // 2) w przeciwnym razie (lub gdy dokument nic nie da) - z naj\u015bwie\u017cszego zatwierdzonego ruchu partii do NAW.
    function loadWhereHistory(mc, st, lots) {
        const pickingId = getPickingId();
        const key = `${pickingId}#${lots.join('|')}`;
        if (st.histKey === key || st.histLoading) return;
        st.histKey = key;
        st.hist = new Map();
        if (!lots.length) return;
        st.histLoading = true;

        const fields = ['lot_id', 'location_id', 'date'];
        const fill = (list) => {
            for (const l of list) {
                const lot = l.lot_id ? l.lot_id[1] : '';
                if (!lot || st.hist.has(lot) || !l.location_id) continue;
                st.hist.set(lot, { loc: l.location_id[1], date: formatServerDate(l.date) });
            }
        };
        const base = [
            ['product_id', '=', st.productId],
            ['state', '=', 'done'],
        ];

        (async () => {
            let origins = [];
            if (pickingId) {
                try {
                    const p = await rpcSearchRead('stock.picking', [['id', '=', pickingId]], ['origin']);
                    const o = p[0] && p[0].origin;
                    if (o) origins = String(o).split(/[,;\s]+/).filter(Boolean);
                } catch (e) {
                    console.warn('[Odoo Pro] nie uda\u0142o si\u0119 odczyta\u0107 dokumentu \u017ar\u00f3d\u0142owego', e);
                }
            }
            if (origins.length) {
                fill(
                    await rpcSearchRead(
                        'stock.move.line',
                        base.concat([
                            ['lot_id.name', 'in', lots],
                            ['picking_id.name', 'in', origins],
                            ['location_id.complete_name', 'not ilike', 'NAW/'],
                        ]),
                        fields,
                        { order: 'date desc, id desc', limit: 200 }
                    )
                );
            }
            const missing = lots.filter((l) => !st.hist.has(l));
            if (missing.length) {
                fill(
                    await rpcSearchRead(
                        'stock.move.line',
                        base.concat([
                            ['lot_id.name', 'in', missing],
                            ['location_dest_id.complete_name', '=like', 'NAW/%'],
                        ]),
                        fields,
                        { order: 'date desc, id desc', limit: 200 }
                    )
                );
            }
        })()
            .catch((e) => console.warn('[Odoo Pro] historia partii nieudana', e))
            .finally(() => {
                st.histLoading = false;
                if (mc.isConnected) scanMaxButtons();
            });
    }

    // tekst z kolumny "Skompletuj z" (albo zapami\u0119tany, gdy wiersz jest w trybie edycji)
    function rowPickText(row, st) {
        const cell = row.querySelector('td[name="quant_id"]');
        const span = cell && cell.querySelector('span[data-tooltip], span.text-truncate');
        let txt = span ? span.textContent.trim() : '';
        if (!txt && st.rows.has(row.dataset.id)) txt = st.rows.get(row.dataset.id);
        return txt;
    }

    // ---- tooltip z lokalizacjami (mo\u017cna z niego kopiowa\u0107 tekst) ----
    // Znika dopiero po zjechaniu kursorem poza przycisk i okienko (z kr\u00f3tkim op\u00f3\u017anieniem),
    // a w trakcie zaznaczania tekstu mysz\u0105 zostaje, dop\u00f3ki nie pu\u015bcisz przycisku.
    let proTip = null;
    let proTipSelecting = false;
    let proTipTimer = null;

    function cancelProTipHide() {
        if (proTipTimer) {
            clearTimeout(proTipTimer);
            proTipTimer = null;
        }
    }

    function hideProTip() {
        cancelProTipHide();
        proTipSelecting = false;
        if (proTip) {
            proTip.el.remove();
            proTip = null;
        }
    }

    function scheduleProTipHide() {
        cancelProTipHide();
        proTipTimer = setTimeout(() => {
            proTipTimer = null;
            if (!proTip || proTipSelecting) return;
            if (proTip.el.matches(':hover') || proTip.anchor.matches(':hover')) return;
            hideProTip();
        }, 250);
    }

    function showProTip(btn) {
        hideProTip();
        let data;
        try {
            data = JSON.parse(btn.dataset.tip || '');
        } catch (e) {
            return;
        }
        const el = document.createElement('div');
        el.className = 'o_pro_tip';

        const head = document.createElement('div');
        head.className = 'o_pro_tip_head';
        if (data.prev) {
            head.textContent = data.prevQty
                ? `Poprzednio: ${data.prev} \u00b7 ${data.prevQty}`
                : `Poprzednio: ${data.prev}`;
        } else {
            head.textContent = 'Brak poprzedniej lokalizacji';
        }
        el.appendChild(head);

        if (!data.others.length) {
            const none = document.createElement('div');
            none.textContent = 'Brak innych lokalizacji.';
            el.appendChild(none);
        } else {
            const label = document.createElement('div');
            label.textContent = data.prev ? 'Le\u017cy tak\u017ce w:' : 'Le\u017cy w:';
            label.style.marginTop = '4px';
            el.appendChild(label);
            const table = document.createElement('table');
            const hr = table.insertRow();
            ['Miejsce', 'Partia', 'Stan'].forEach((t, i) => {
                const th = document.createElement('th');
                th.textContent = t;
                if (i === 2) th.className = 'o_pro_tip_num';
                hr.appendChild(th);
            });
            data.others.slice(0, 10).forEach((o) => {
                const tr = table.insertRow();
                [o.loc, o.lot, o.qty].forEach((t, i) => {
                    const td = tr.insertCell();
                    td.textContent = t;
                    if (i === 2) td.className = 'o_pro_tip_num';
                });
            });
            el.appendChild(table);
            if (data.others.length > 10) {
                const more = document.createElement('div');
                more.textContent = `\u2026i ${data.others.length - 10} wi\u0119cej`;
                el.appendChild(more);
            }
        }

        // okienko jest interaktywne: nie przepuszczamy zdarze\u0144 do Odoo (np. "klikni\u0119cie poza list\u0105")
        el.addEventListener('mouseenter', cancelProTipHide);
        el.addEventListener('mouseleave', () => {
            if (!proTipSelecting) scheduleProTipHide();
        });
        el.addEventListener('mousedown', (ev) => {
            proTipSelecting = true;
            ev.stopPropagation();
        });
        el.addEventListener('mouseup', (ev) => ev.stopPropagation());
        el.addEventListener('click', (ev) => ev.stopPropagation());

        document.body.appendChild(el);
        const r = btn.getBoundingClientRect();
        const tw = el.offsetWidth;
        const th = el.offsetHeight;
        const left = Math.max(8, Math.min(r.right - tw, window.innerWidth - tw - 8));
        let top = r.bottom + 2;
        if (top + th > window.innerHeight - 8) top = Math.max(8, r.top - th - 2);
        el.style.left = `${left}px`;
        el.style.top = `${top}px`;
        proTip = { el, anchor: btn };
    }

    document.addEventListener(
        'mouseover',
        (ev) => {
            const b = ev.target.closest && ev.target.closest('.o_pro_prev_btn');
            if (!b) return;
            if (proTip && proTip.anchor === b) cancelProTipHide();
            else showProTip(b);
        },
        true
    );
    document.addEventListener(
        'mouseout',
        (ev) => {
            const b = ev.target.closest && ev.target.closest('.o_pro_prev_btn');
            if (b) scheduleProTipHide();
        },
        true
    );
    // koniec zaznaczania tekstu w okienku: je\u015bli kursor jest ju\u017c poza nim, chowamy
    document.addEventListener(
        'mouseup',
        () => {
            if (!proTipSelecting) return;
            proTipSelecting = false;
            scheduleProTipHide();
        },
        true
    );

    // ---- ustawienie "Przechowuj w" na poprzedni\u0105 lokalizacj\u0119 ----
    // Pole many2one trzeba wype\u0142ni\u0107 tak jak cz\u0142owiek: wej\u015b\u0107 w edycj\u0119 kom\u00f3rki, wpisa\u0107 tekst,
    // poczeka\u0107 na podpowiedzi i wybra\u0107 dok\u0142adnie t\u0119 lokalizacj\u0119. Ka\u017cdy krok jest sprawdzany,
    // a ca\u0142o\u015b\u0107 powtarzana, je\u015bli Odoo w mi\u0119dzyczasie przerysuje wiersz.
    const normText = (t) => String(t || '').replace(/\s+/g, ' ').trim();

    // Czekamy na podpowied\u017a o dok\u0142adnie takiej nazwie. Nie czekamy na "uspokojenie" listy:
    // dok\u0142adne dopasowanie jest poprawne niezale\u017cnie od tego, czy lista jest ju\u017c po wyszukaniu.
    async function waitForLocationOption(input, target) {
        const t0 = Date.now();
        while (Date.now() - t0 < 3500) {
            if (!input.isConnected) return null;
            const exact = m2oOptionLinks().find((a) => normText(a.textContent) === target);
            if (exact) return exact;
            await sleep(30);
        }
        return null;
    }

    async function tryTypeLocation(rowId, target, typed, modal) {
        const sel = `tr.o_data_row[data-id="${CSS.escape(rowId)}"]`;
        const getTd = () => {
            const row = document.querySelector(sel);
            return row ? row.querySelector('td[name="location_dest_id"]') : null;
        };

        // 1. wej\u015bcie w tryb edycji kom\u00f3rki
        let td = getTd();
        if (!td) return true; // wiersz znikn\u0105\u0142 (np. okno zamkni\u0119te) - nie ma co powtarza\u0107
        let input = td.querySelector('input');
        if (!input) td.click();
        for (let i = 0; i < 60 && !input; i++) {
            await sleep(25);
            td = getTd();
            if (!td) return true;
            input = td.querySelector('input');
            if (!input && i === 24) td.click();
        }
        if (!input) return false;

        // Odoo potrafi tu\u017c po wej\u015bciu w edycj\u0119 przerysowa\u0107 pole - kr\u00f3tka chwila i bierzemy aktualny input
        await sleep(40);
        td = getTd();
        input = td && td.querySelector('input');
        if (!input) return false;

        // 2. wpisanie nazwy
        input.focus();
        input.select();
        nativeInputValueSetter.call(input, typed);
        input.dispatchEvent(new Event('input', { bubbles: true }));

        // 3. wyb\u00f3r dok\u0142adnej podpowiedzi
        const link = await waitForLocationOption(input, target);
        if (!link) return false;
        link.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
        link.click();

        // 4. czekamy, a\u017c warto\u015b\u0107 trafi do pola, i od razu ko\u0144czymy edycj\u0119 wiersza
        for (let i = 0; i < 40 && input.isConnected && normText(input.value) !== target; i++) {
            await sleep(30);
        }
        finishRowEdit(modal, input.isConnected ? input : null);

        // 5. sprawdzamy, czy wiersz po zapisie faktycznie pokazuje wybran\u0105 lokalizacj\u0119
        for (let i = 0; i < 40; i++) {
            await sleep(40);
            const t = getTd();
            if (!t) return true;
            if (t.querySelector('input')) continue; // wiersz jeszcze w edycji
            if (normText(t.textContent) === target || normText(t.getAttribute('data-tooltip')) === target) {
                return true;
            }
        }
        return false;
    }

    async function applyPrevLocation(rowId, btn) {
        if (btn.classList.contains('o_pro_busy')) return;
        const target = normText(btn.dataset.target);
        const modal = btn.closest('.modal');
        if (!target || !modal) return;
        btn.classList.add('o_pro_busy');
        hideProTip();
        try {
            for (let attempt = 0; attempt < 3; attempt++) {
                // ostatnia pr\u00f3ba: wpisujemy tylko ko\u0144c\u00f3wk\u0119 (np. S-8-9-1), wybieramy nadal pe\u0142n\u0105 nazw\u0119
                const typed = attempt === 2 ? target.split('/').pop() : target;
                if (await tryTypeLocation(rowId, target, typed, modal)) return;
                await sleep(200);
            }
            console.warn('[Odoo Pro] nie uda\u0142o si\u0119 ustawi\u0107 poprzedniej lokalizacji:', target);
        } catch (e) {
            console.warn('[Odoo Pro] ustawienie poprzedniej lokalizacji nieudane', e);
        } finally {
            btn.classList.remove('o_pro_busy');
        }
    }

    function renderPrevButton(mc, st, row, finished) {
        const rm = row.querySelector('td.o_list_record_remove');
        if (!rm) return;
        let btn = rm.querySelector('.o_pro_prev_btn');

        const txt = rowPickText(row, st);
        let lot = '';
        let h = null;
        if (!finished && isNaw(txt)) {
            const i = txt.indexOf(' - ');
            lot = i >= 0 ? txt.slice(i + 3).trim() : '';
            h = lot && st.hist ? st.hist.get(lot) : null;
        }
        const histReady = !!st.hist && !st.histLoading;
        const elsewhere = st.quants.filter((q) => !isNaw(q.loc));
        // bez partii - nic nie poka\u017cemy; bez poprzedniej lokalizacji pokazujemy ikon\u0119 listy (o ile co\u015b le\u017cy w magazynie)
        if (!lot || (!h && (!histReady || !elsewhere.length))) {
            if (btn) btn.remove();
            return;
        }

        const toTip = (q) => ({
            loc: shortLocation(q.loc),
            lot: q.lot,
            qty: `${formatQty(q.quantity)} ${q.unit}`.trim(),
        });
        const sortLoc = (a, b) => a.loc.localeCompare(b.loc, 'pl', { numeric: true });
        let tipObj;
        let labelText = '';
        if (h) {
            const prevQuants = st.quants.filter((q) => q.loc === h.loc);
            const prevQty = prevQuants.length
                ? `${formatQty(prevQuants.reduce((sum, q) => sum + q.quantity, 0))} ${prevQuants[0].unit}`.trim()
                : '';
            tipObj = {
                prev: shortLocation(h.loc),
                prevQty,
                others: elsewhere.filter((q) => q.loc !== h.loc).map(toTip).sort(sortLoc),
            };
            labelText = shortLocation(h.loc);
        } else {
            tipObj = { prev: '', prevQty: '', others: elsewhere.map(toTip).sort(sortLoc) };
        }
        const tip = JSON.stringify(tipObj);

        if (!btn) {
            btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'o_pro_prev_btn';
            btn.tabIndex = -1;
            const icon = document.createElement('i');
            const label = document.createElement('span');
            btn.append(icon, label);
            const rowId = row.dataset.id;
            btn.addEventListener('click', (ev) => {
                // nie usuwaj wiersza i nie otwieraj edycji kom\u00f3rki pod spodem
                ev.preventDefault();
                ev.stopPropagation();
                ev.stopImmediatePropagation();
                if (btn.dataset.target) applyPrevLocation(rowId, btn);
            });
        }
        const icon = btn.querySelector('i');
        const iconCls = h ? 'fa fa-undo' : 'fa fa-list';
        if (icon.className !== iconCls) icon.className = iconCls;
        const label = btn.querySelector('span');
        if (label.textContent !== labelText) label.textContent = labelText;
        const aria = h ? 'Ustaw poprzedni\u0105 lokalizacj\u0119' : 'Poka\u017c lokalizacje tego surowca';
        if (btn.getAttribute('aria-label') !== aria) btn.setAttribute('aria-label', aria);
        if (h) {
            if (btn.dataset.target !== h.loc) btn.dataset.target = h.loc;
        } else if (btn.dataset.target) {
            delete btn.dataset.target;
        }
        if (btn.dataset.tip !== tip) btn.dataset.tip = tip;
        // przycisk zawsze na samym pocz\u0105tku, czyli na lewo od MAX
        if (rm.firstChild !== btn) rm.insertBefore(btn, rm.firstChild);
    }

    function renderPrevButtons(mc, st) {
        // przycisk usuni\u0119ty - partie pokazuje tabelka w prawym dolnym rogu (dialog-lots-panel.js)
        mc.querySelectorAll('.o_pro_prev_btn').forEach((b) => b.remove());
        return;
        const host = mc.querySelector('div[name="move_line_ids"]');
        if (!host) return;
        if (proTip && !proTip.anchor.isConnected) hideProTip();
        // status transferu z paska statusu formularza pod oknem - po wykonaniu / anulowaniu przyciski zb\u0119dne
        const cur = document.querySelector(
            '.o_form_view.o_action .o_statusbar_status .o_arrow_button_current'
        );
        const pickState = cur ? cur.getAttribute('data-value') : null;
        const finished = pickState === 'done' || pickState === 'cancel';
        if (!finished) loadWhereHistory(mc, st, whereLotsFromRows(mc, st).lots);
        host.querySelectorAll('tbody tr.o_data_row').forEach((row) =>
            renderPrevButton(mc, st, row, finished)
        );
    }

    function scanMaxButtons() {
        document.querySelectorAll('.modal-content').forEach((mc) => {
            if (!mc.querySelector('div[name="move_line_ids"]')) return;
            const link = mc.querySelector('div[name="product_id"] a[href*="/product.product/"]');
            if (!link) return;
            const pm = link.getAttribute('href').match(/product\.product\/(\d+)/);
            if (!pm) return;

            let st = maxState.get(mc);
            if (!st) {
                st = {
                    productId: parseInt(pm[1], 10),
                    quants: null,
                    loading: null,
                    failed: false,
                    rows: new Map(),
                };
                maxState.set(mc, st);
            }
            if (!st.quants) {
                if (!st.loading && !st.failed) loadMaxQuants(mc, st);
                return;
            }
            mc.querySelectorAll('div[name="move_line_ids"] tbody tr.o_data_row').forEach((row) =>
                renderMaxButton(mc, st, row)
            );
            renderPrevButtons(mc, st);
        });
    }

    // ---- Okno "Szczeg\u00f3\u0142owe operacje": tabelka partii w prawym dolnym rogu (nad tre\u015bci\u0105, poza oknem) ----
    // Kolumny: miejsce, partia, data przydatno\u015bci, ilo\u015b\u0107.
    // Sortowanie (cmpStock w core.js): WH wg daty przydatno\u015bci i miejsca od najbli\u017cszego, potem nawa\u017calnia od najstarszej,
    // na ko\u0144cu bazowe. Wida\u0107 3 pozycje, reszta pod przyciskiem (przewijana lista).
    const LOTS_TTL_MS = 30 * 1000;
    const lotsCache = new Map(); // productId -> { at, rows }
    let lotsOpenFor = 0;   // produkt, dla kt\u00f3rego panel jest pokazany
    let lotsLoadingFor = 0;
    let lotsExpanded = false; // pe\u0142na (przewijana) lista zamiast 3 pozycji
    let lotsLast = null;      // ostatnio narysowane wiersze (do przerysowania po klikni\u0119ciu "Poka\u017c wi\u0119cej")
    const LOTS_LIMIT = 3;

    // id produktu z otwartego okna "Szczeg\u00f3\u0142owe operacje" (0 = brak okna)
    function openMoveDialogProduct() {
        for (const mc of document.querySelectorAll('.modal-content')) {
            if (!mc.querySelector('div[name="move_line_ids"]')) continue;
            const link = mc.querySelector('div[name="product_id"] a[href*="/product.product/"]');
            const pm = link && link.getAttribute('href').match(/product\.product\/(\d+)/);
            if (pm) return parseInt(pm[1], 10);
        }
        return openRowProduct();
    }

    // rozwini\u0119ty surowiec w tabeli ruch\u00f3w (wydania / wewn\u0119trzne, desktop) -> jego partie w tym samym panelu
    function openRowProduct() {
        if (typeof dlOpenId === 'undefined' || !dlOpenId || !ml || !ml.moves) return 0;
        if (!document.querySelector('.o_pro_dl_on tr.o_pro_dl_sub:not([hidden])')) return 0;
        const m = ml.moves.find((x) => x.id === dlOpenId);
        return m ? m.productId : 0;
    }

    // Stany wewn\u0119trzne danego produktu (qty > 0) + data przydatno\u015bci z partii (stock.lot)
    async function loadLotRows(productId) {
        const quants = await rpcSearchRead(
            'stock.quant',
            [
                ['product_id', '=', productId],
                ['location_id.usage', '=', 'internal'],
                '|', '|',
                ['location_id.complete_name', '=like', 'WH/%'],
                ['location_id.complete_name', '=like', 'NAW/%'],
                ['location_id.complete_name', '=like', 'BAZ/%'],
                ['quantity', '>', 0],
            ],
            ['location_id', 'lot_id', 'quantity', 'product_uom_id']
        );
        const lotIds = [...new Set(quants.filter((q) => q.lot_id).map((q) => q.lot_id[0]))];
        const expByLot = new Map();
        if (lotIds.length) {
            const lots = await rpcSearchRead('stock.lot', [['id', 'in', lotIds]], ['expiration_date']);
            lots.forEach((l) => expByLot.set(l.id, l.expiration_date || ''));
        }
        return quants.map((q) => ({
            full: q.location_id ? q.location_id[1] : '',
            loc: q.location_id ? mlSrcLoc(q.location_id[1]) : '',
            quar: q.location_id ? /kwarantann/i.test(q.location_id[1]) : false,
            lot: q.lot_id ? q.lot_id[1] : '',
            exp: q.lot_id ? expByLot.get(q.lot_id[0]) || '' : '',
            qty: q.quantity || 0,
            unit: q.product_uom_id ? q.product_uom_id[1] : '',
        }));
    }

    function sortLotRows(rows) {
        return rows.slice().sort((a, b) => cmpStock({ loc: a.full, exp: a.exp, lot: a.lot }, { loc: b.full, exp: b.exp, lot: b.lot }, shortLocation));
    }

    function formatExpDate(exp) {
        const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(exp || '');
        return m ? `${m[3]}.${m[2]}.${m[1]}` : '-';
    }

    function formatLotQty(v) {
        return Number(v).toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    }

    function ensureLotsPanel() {
        let el = document.querySelector('.o_pro_lots_panel');
        if (!el) {
            el = document.createElement('div');
            el.className = 'o_pro_lots_panel';
            el.addEventListener('click', (ev) => {
                if (!ev.target.closest || !ev.target.closest('.o_pro_lots_more')) return;
                lotsExpanded = !lotsExpanded;
                if (lotsLast) renderLotsPanel(lotsLast);
            });
            document.body.appendChild(el);
        }
        return el;
    }

    function removeLotsPanel() {
        const el = document.querySelector('.o_pro_lots_panel');
        if (el) el.remove();
    }

    function renderLotsPanel(state) {
        // state: 'loading' | 'error' | rows
        const el = ensureLotsPanel();
        lotsLast = typeof state === 'string' ? null : state;
        const key = typeof state === 'string' ? state : JSON.stringify(state) + lotsOpenFor + (lotsExpanded ? 'x' : '');
        if (el.dataset.key === key) return; // bez zmian - nie dotykamy DOM (brak p\u0119tli z obserwatorem)
        el.dataset.key = key;
        el.textContent = '';

        const head = document.createElement('div');
        head.className = 'o_pro_lots_head';
        head.textContent = 'Partie tego surowca';
        el.appendChild(head);

        if (state === 'loading') {
            const d = document.createElement('div');
            d.className = 'o_pro_lots_empty';
            d.textContent = '\u0141adowanie...';
            el.appendChild(d);
            return;
        }
        if (state === 'error') {
            const d = document.createElement('div');
            d.className = 'o_pro_lots_empty';
            d.textContent = 'Nie uda\u0142o si\u0119 pobra\u0107 partii';
            el.appendChild(d);
            return;
        }
        if (!state.length) {
            const d = document.createElement('div');
            d.className = 'o_pro_lots_empty';
            d.textContent = 'Brak stanu w magazynie';
            el.appendChild(d);
            return;
        }

        const wrap = document.createElement('div');
        wrap.className = 'o_pro_lots_wrap' + (lotsExpanded ? ' o_pro_lots_open' : '');
        const table = document.createElement('table');
        const hr = table.insertRow();
        ['Partia', 'Data', 'Miejsce', 'Ilo\u015b\u0107'].forEach((t, i) => {
            const th = document.createElement('th');
            th.textContent = t;
            if (i === 3) th.className = 'o_pro_lots_num';
            hr.appendChild(th);
        });
        (lotsExpanded ? state : state.slice(0, LOTS_LIMIT)).forEach((r) => {
            const tr = table.insertRow();
            const cls = [];
            if (r.quar) cls.push('o_pro_lots_quar');
            if (isExpiredRaw(r.exp)) cls.push('o_pro_lots_expired');
            if (cls.length) tr.className = cls.join(' ');
            [r.lot, formatExpDate(r.exp), r.loc, formatLotQty(r.qty) + ' ' + r.unit].forEach((t, i) => {
                const td = tr.insertCell();
                td.textContent = t;
                if (i === 3) td.className = 'o_pro_lots_num';
            });
        });
        wrap.appendChild(table);
        el.appendChild(wrap);
        if (state.length > LOTS_LIMIT) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'o_pro_lots_more';
            btn.textContent = lotsExpanded ? 'Poka\u017c mniej' : `Poka\u017c wi\u0119cej (${state.length - LOTS_LIMIT})`;
            el.appendChild(btn);
        }
    }

    function scanDialogLotsPanel() {
        const pid = openMoveDialogProduct();
        if (!pid) {
            removeLotsPanel();
            lotsOpenFor = 0;
            return;
        }
        if (pid !== lotsOpenFor) {
            lotsOpenFor = pid;
            lotsExpanded = false;
            const el = document.querySelector('.o_pro_lots_panel');
            if (el) el.dataset.key = '';
        }
        const cached = lotsCache.get(pid);
        if (cached && Date.now() - cached.at < LOTS_TTL_MS) {
            renderLotsPanel(sortLotRows(cached.rows));
            return;
        }
        renderLotsPanel('loading');
        if (lotsLoadingFor === pid) return;
        lotsLoadingFor = pid;
        loadLotRows(pid)
            .then((rows) => {
                lotsCache.set(pid, { at: Date.now(), rows });
                if (lotsOpenFor === pid) renderLotsPanel(sortLotRows(rows));
            })
            .catch((err) => {
                console.warn('[Odoo Pro] partie tego surowca:', err);
                if (lotsOpenFor === pid) renderLotsPanel('error');
            })
            .finally(() => {
                if (lotsLoadingFor === pid) lotsLoadingFor = 0;
            });
    }

    // ---- Przyj\u0119cia: import pozycji z wklejonego tekstu (okno "Szczeg\u00f3\u0142owe operacje", przycisk "Import") ----
    // Format wiersza (kolumny rozdzielone tabulatorem, tak jak przy kopiowaniu z arkusza):
    //   0 data przyj\u0119cia (ignorowana) | 1 numer surowca | 2 nazwa | 3 numer partii | 4 ilo\u015b\u0107 |
    //   5 data przydatno\u015bci (dd.mm.rrrr) | 6 miejsce (np. 1-1-3) | reszta ignorowana
    // Kontrola: numer surowca musi by\u0107 zgodny z surowcem otwartego okna (default_code), miejsce musi istnie\u0107.
    // Ostatnie 3 kolumny wiersza to checkboxy: MIKROBIOLOGIA | KWARANTANNA | A-TEST (TRUE/FALSE, puste kolumny na ko\u0144cu s\u0105 pomijane).
    // Miejsce z importu (np. 10-1-2) zale\u017cy od KWARANTANNA:
    //   FALSE -> "WH/Zapasy/S/S-10-1-2"      TRUE -> "WH/Zapasy (k)/S (k)/S-10-1-2 (kwarantanna)"
    // Magazyn (np. "WH") bierzemy z miejsca docelowego ruchu. MIKROBIOLOGIA i A-TEST s\u0105 pomijane.
    // Ca\u0142a paczka jest walidowana przed zapisem - przy jakimkolwiek b\u0142\u0119dzie nic nie jest tworzone.
    let impBusy = false;

    function impNum(s) {
        const t = String(s || '').replace(/\s/g, '').replace(',', '.');
        return /^\d+(\.\d+)?$/.test(t) ? parseFloat(t) : NaN;
    }

    function impBool(s) {
        const t = String(s || '').trim().toLowerCase();
        if (['true', 'prawda', '1', 'tak', 'yes'].includes(t)) return true;
        if (['false', 'fa\u0142sz', 'falsz', '0', 'nie', 'no'].includes(t)) return false;
        return null;
    }

    // "09.09.2029" -> "2029-09-08 22:00:00" (p\u00f3\u0142noc czasu lokalnego w UTC, tak jak zapisuje Odoo)
    function impDate(s) {
        const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(String(s || '').trim());
        if (!m) return null;
        const d = new Date(+m[3], +m[2] - 1, +m[1], 0, 0, 0);
        if (d.getFullYear() !== +m[3] || d.getMonth() !== +m[2] - 1 || d.getDate() !== +m[1]) return null;
        return d.toISOString().slice(0, 19).replace('T', ' ');
    }

    function impParse(text) {
        const rows = [];
        const errors = [];
        String(text || '')
            .split(/\r?\n/)
            .forEach((raw, i) => {
                if (!raw.trim()) return;
                const n = i + 1;
                let c = raw.split('\t').map((x) => x.trim());
                if (c.length < 7) c = raw.trim().split(/\s{2,}/).map((x) => x.trim()); // wklejone bez tabulator\u00f3w
                while (c.length && c[c.length - 1] === '') c.pop(); // puste kolumny na ko\u0144cu
                if (c.length < 10) {
                    errors.push(`Linia ${n}: za ma\u0142o kolumn (jest ${c.length}, potrzeba min. 10: ... miejsce, ..., MIKROBIOLOGIA, KWARANTANNA, A-TEST)`);
                    return;
                }
                const quar = impBool(c[c.length - 2]);
                const row = { n, code: c[1], lot: c[3], qty: impNum(c[4]), expRaw: c[5], exp: impDate(c[5]), loc: c[6], quar: !!quar };
                const bad = [];
                if (quar === null || impBool(c[c.length - 1]) === null || impBool(c[c.length - 3]) === null) {
                    bad.push('ostatnie 3 kolumny (MIKROBIOLOGIA, KWARANTANNA, A-TEST) musz\u0105 by\u0107 TRUE/FALSE');
                }
                if (!row.code) bad.push('brak numeru surowca');
                if (!row.lot) bad.push('brak numeru partii');
                if (!(row.qty > 0)) bad.push(`b\u0142\u0119dna ilo\u015b\u0107 "${c[4]}"`);
                if (!row.exp) bad.push(`b\u0142\u0119dna data przydatno\u015bci "${c[5]}"`);
                if (!row.loc) bad.push('brak miejsca');
                if (bad.length) errors.push(`Linia ${n}: ${bad.join(', ')}`);
                else rows.push(row);
            });
        if (!rows.length && !errors.length) errors.push('Nie wklejono \u017cadnych wierszy');
        return { rows, errors };
    }

    function impDialogInfo(mc) {
        const link = mc.querySelector('div[name="product_id"] a[href*="/product.product/"]');
        const pm = link && link.getAttribute('href').match(/product\.product\/(\d+)/);
        const demandEl = mc.querySelector('div[name="product_uom_qty"]');
        const demand = demandEl ? parseFloat(demandEl.textContent.replace(/\s/g, '').replace(',', '.')) : NaN;
        return { productId: pm ? parseInt(pm[1], 10) : 0, demand, pickingId: getPickingId() };
    }

    async function impRun(mc, text) {
        const { rows, errors } = impParse(text);
        if (errors.length) return { errors };
        const info = impDialogInfo(mc);
        if (!info.productId || !info.pickingId) return { errors: ['Nie ustalono surowca lub transferu - zapisz transfer i otw\u00f3rz okno ponownie'] };

        const [prod, picks, moves] = await Promise.all([
            rpcSearchRead('product.product', [['id', '=', info.productId]], ['default_code', 'display_name']),
            rpcSearchRead('stock.picking', [['id', '=', info.pickingId]], ['state', 'picking_type_code', 'location_dest_id']),
            rpcSearchRead(
                'stock.move',
                [['picking_id', '=', info.pickingId], ['product_id', '=', info.productId]],
                ['product_uom_qty', 'product_uom', 'location_id', 'location_dest_id']
            ),
        ]);
        const pk = picks[0];
        if (!pk || pk.picking_type_code !== 'incoming') return { errors: ['Import dzia\u0142a tylko w przyj\u0119ciach'] };
        if (pk.state === 'done' || pk.state === 'cancel') return { errors: ['Transfer jest zatwierdzony lub anulowany'] };
        if (!moves.length) return { errors: ['Ten surowiec nie jest jeszcze zapisany w transferze - zapisz transfer i otw\u00f3rz okno ponownie'] };
        const move =
            (moves.length > 1 && moves.find((m) => Math.abs(m.product_uom_qty - info.demand) < 1e-6)) || moves[0];

        // magazyn (np. "WH") z miejsca docelowego ruchu / transferu
        const destIds = [...new Set([move.location_dest_id && move.location_dest_id[0], pk.location_dest_id && pk.location_dest_id[0]].filter(Boolean))];
        const destLocs = destIds.length ? await rpcSearchRead('stock.location', [['id', 'in', destIds]], ['complete_name']) : [];
        const destRef = destLocs.find((l) => move.location_dest_id && l.id === move.location_dest_id[0]) || destLocs[0];
        const whName = destRef ? destRef.complete_name.split('/')[0] : 'WH';

        // 1) zgodno\u015b\u0107 numeru surowca
        const want = String((prod[0] && prod[0].default_code) || '').trim().toLowerCase();
        const errs = [];
        rows.forEach((r) => {
            if (r.code.toLowerCase() !== want) {
                errs.push(`Linia ${r.n}: numer surowca ${r.code} nie zgadza si\u0119 z oknem (${(prod[0] && prod[0].default_code) || 'brak kodu'})`);
            }
        });
        if (errs.length) return { errors: errs };

        // 2) miejsca: kwarantanna FALSE -> WH/Zapasy/S/S-10-1-2, TRUE -> WH/Zapasy (k)/S (k)/S-10-1-2 (kwarantanna)
        const locIds = new Map();
        const locKey = (r) => (r.quar ? 'k:' : 'n:') + r.loc;
        const fullName = (r) => (r.quar ? `${whName}/Zapasy (k)/S (k)/S-${r.loc} (kwarantanna)` : `${whName}/Zapasy/S/S-${r.loc}`);
        const uniq = new Map(rows.map((r) => [locKey(r), r]));
        await Promise.all(
            [...uniq.values()].map(async (r) => {
                const want = fullName(r);
                const tail = want.slice(want.lastIndexOf('/'));
                const res = await rpcSearchRead(
                    'stock.location',
                    [['usage', '=', 'internal'], ['complete_name', 'ilike', tail]],
                    ['complete_name']
                );
                const hit = res.filter((l) => l.complete_name === want);
                locIds.set(locKey(r), hit.length === 1 ? hit[0].id : hit.length ? -1 : 0);
            })
        );
        rows.forEach((r) => {
            const id = locIds.get(locKey(r));
            if (id === 0) errs.push(`Linia ${r.n}: nie znaleziono miejsca ${fullName(r)}`);
            else if (id === -1) errs.push(`Linia ${r.n}: miejsce ${fullName(r)} jest niejednoznaczne`);
        });
        if (errs.length) return { errors: errs };

        // 3) istniej\u0105ce partie - je\u015bli partia ju\u017c jest, podpinamy j\u0105 zamiast tworzy\u0107 now\u0105
        const lotNames = [...new Set(rows.map((r) => r.lot))];
        const lots = await rpcSearchRead(
            'stock.lot',
            [['product_id', '=', info.productId], ['name', 'in', lotNames]],
            ['name']
        );
        const lotByName = new Map(lots.map((l) => [l.name, l.id]));

        const vals = rows.map((r) => {
            const v = {
                move_id: move.id,
                picking_id: info.pickingId,
                product_id: info.productId,
                product_uom_id: move.product_uom[0],
                location_id: move.location_id[0],
                location_dest_id: locIds.get(locKey(r)),
                quantity: r.qty,
            };
            // lot_name zawsze (to pole pokazuje okno); istniej\u0105c\u0105 parti\u0119 dodatkowo podpinamy przez lot_id
            v.lot_name = r.lot;
            v.expiration_date = r.exp;
            if (lotByName.has(r.lot)) v.lot_id = lotByName.get(r.lot);
            return v;
        });
        let ids = await rpcCall('stock.move.line', 'create', [vals]); // jedna transakcja - wszystko albo nic
        if (!Array.isArray(ids)) ids = [ids];
        qtAutoAdd(ids); // wyb\u00f3r KWARANTANNA z importu ma zosta\u0107 (bez automatu)

        // usuwamy domy\u015bln\u0105 pust\u0105 pozycj\u0119 (bez partii) utworzon\u0105 przez Odoo dla tego ruchu
        const old = await rpcSearchRead(
            'stock.move.line',
            [['move_id', '=', move.id], ['id', 'not in', ids], ['lot_id', '=', false], ['lot_name', 'in', [false, '']]],
            ['id']
        );
        if (old.length) await rpcCall('stock.move.line', 'unlink', [old.map((l) => l.id)]);
        return {
            created: vals.length,
            removed: old.length,
            reused: rows.filter((r) => lotByName.has(r.lot)).length,
        };
    }

    function impOpenOverlay(mc) {
        if (document.querySelector('.o_pro_imp_overlay')) return;
        const ov = document.createElement('div');
        ov.className = 'o_pro_imp_overlay';
        const box = document.createElement('div');
        box.className = 'o_pro_imp_box';
        const h = document.createElement('div');
        h.className = 'o_pro_imp_title';
        h.textContent = 'Import przyj\u0119cia surowca';
        const ta = document.createElement('textarea');
        ta.className = 'o_pro_imp_text';
        ta.rows = 8;
        ta.placeholder =
            'DATA PRZYJ\u0118CIA\tKOD SUROWCA\tNAZWA SUROWCA\tNR PARTII\tILO\u015a\u0106 (kg)\tBBD\tLOKALIZACJA\tDOSTAWCA\tSTATUS\tODOO\tMIKROBIOLOGIA\tKWARANTANNA\tA-TEST\n' +
            '30.10.2026\t1.1-0323\tNUVICOL UC-II\t251102F\t12\t03.11.2028\t10-1-2\t10KATE\tPRZYJ\u0118TE NA MAGAZYN\t-\tTRUE\tFALSE\tTRUE';
        const msg = document.createElement('pre');
        msg.className = 'o_pro_imp_msg';
        const bar = document.createElement('div');
        bar.className = 'o_pro_imp_bar';
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.className = 'btn btn-secondary';
        cancel.textContent = 'Anuluj';
        const go = document.createElement('button');
        go.type = 'button';
        go.className = 'btn btn-primary';
        go.textContent = 'Importuj';
        bar.append(cancel, go);
        box.append(h, ta, msg, bar);
        ov.appendChild(box);
        document.body.appendChild(ov);
        ta.focus();

        const close = () => ov.remove();
        cancel.addEventListener('click', close);
        // Escape zamyka tylko nasze okno (nie okno Odoo pod spodem)
        ov.addEventListener('keydown', (ev) => {
            ev.stopPropagation();
            if (ev.key === 'Escape') close();
        });
        go.addEventListener('click', async () => {
            if (impBusy) return;
            impBusy = true;
            go.disabled = true;
            msg.className = 'o_pro_imp_msg';
            msg.textContent = 'Sprawdzanie...';
            try {
                const res = await impRun(mc, ta.value);
                if (res.errors) {
                    msg.classList.add('o_pro_imp_err');
                    msg.textContent = 'Import przerwany, nic nie dodano:\n' + res.errors.join('\n');
                    go.disabled = false;
                } else {
                    msg.classList.add('o_pro_imp_ok');
                    msg.textContent =
                        `Dodano pozycji: ${res.created}` +
                        (res.reused ? ` (istniej\u0105ce partie: ${res.reused})` : '') +
                        (res.removed ? `, usuni\u0119to puste pozycje: ${res.removed}` : '') +
                        '. Od\u015bwie\u017canie...';
                    pickFromCache.version++;
                    setTimeout(() => location.reload(), 700);
                }
            } catch (e) {
                console.warn('[Odoo Pro] import przyj\u0119cia nieudany', e);
                msg.classList.add('o_pro_imp_err');
                msg.textContent = 'B\u0142\u0105d importu: ' + (e && e.message ? e.message : e);
                go.disabled = false;
            } finally {
                impBusy = false;
            }
        });
    }

    // ---- k\u0142\u00f3dka obok kosza w tabeli ruch\u00f3w przyj\u0119cia (formularz transferu, NIE okno "Szczeg\u00f3\u0142owe operacje") ----
    // Jedna k\u0142\u00f3dka na pozycj\u0119 (ruch): jednym klikni\u0119ciem zamienia miejsce docelowe WSZYSTKICH jej partii.
    //   WH/Zapasy/S/S-10-1-2  <->  WH/Zapasy (k)/S (k)/S-10-1-2 (kwarantanna)
    // Miejsce jest podmieniane bezpo\u015brednio w bazie (stock.move.line.location_dest_id), bez wpisywania w pole.
    // Je\u015bli cho\u0107 jedna partia jest poza kwarantann\u0105 -> wszystkie id\u0105 na kwarantann\u0119; je\u015bli wszystkie s\u0105 na kwarantannie -> wszystkie wracaj\u0105.
    function impQuarSwap(name) {
        const t = normText(name);
        let m = /^([^/]+)\/Zapasy\/S\/(S-[^/]+)$/.exec(t);
        if (m) return { to: `${m[1]}/Zapasy (k)/S (k)/${m[2]} (kwarantanna)`, quar: false };
        m = /^([^/]+)\/Zapasy \(k\)\/S \(k\)\/(S-[^/]+) \(kwarantanna\)$/.exec(t);
        if (m) return { to: `${m[1]}/Zapasy/S/${m[2]}`, quar: true };
        return null;
    }

    // stan k\u0142\u00f3dki ruchu: 'none' (brak partii do zmiany), 'quar' (wszystkie na kwarantannie), 'open' (przynajmniej jedna poza)
    function impMoveQuarState(lines) {
        const sw = (lines || []).map((l) => impQuarSwap(l.dest)).filter(Boolean);
        if (!sw.length) return 'none';
        return sw.every((x) => x.quar) ? 'quar' : 'open';
    }

    // todo: [{ id, sw }] - zapisuje nowe miejsca docelowe (sw.to) partii, pogrupowane po miejscu
    async function impWriteQuarTargets(todo) {
        const names = [...new Set(todo.map((x) => x.sw.to))];
        const locs = await rpcSearchRead('stock.location', [['complete_name', 'in', names], ['usage', '=', 'internal']], ['complete_name']);
        const idByName = new Map(locs.map((l) => [l.complete_name, l.id]));
        const missing = names.filter((n) => !idByName.has(n));
        if (missing.length) throw new Error(`Nie znaleziono miejsca: ${missing.join(', ')}`);
        const byTarget = new Map();
        todo.forEach((x) => {
            if (!byTarget.has(x.sw.to)) byTarget.set(x.sw.to, []);
            byTarget.get(x.sw.to).push(x.id);
        });
        for (const [name, ids] of byTarget) await rpcWrite('stock.move.line', ids, { location_dest_id: idByName.get(name) });
    }

    // Domy\u015blnie ka\u017cda partia w przyj\u0119ciu l\u0105duje na kwarantannie: nowa (jeszcze nieogl\u0105dana) partia z miejscem
    // WH/Zapasy/S/S-x jest raz automatycznie przenoszona na kwarantann\u0119. Id obs\u0142u\u017conych partii pami\u0119tamy w localStorage,
    // dzi\u0119ki czemu p\u00f3\u017aniejsze r\u0119czne odblokowanie k\u0142\u00f3dk\u0105 (i partie z importu z KWARANTANNA=FALSE) zostaj\u0105 bez zmian.
    const QT_AUTO_KEY = 'odooProQtAuto';

    function qtAutoLoad() {
        try {
            return new Set(JSON.parse(localStorage.getItem(QT_AUTO_KEY) || '[]'));
        } catch (e) {
            return new Set();
        }
    }

    function qtAutoAdd(ids) {
        try {
            const set = qtAutoLoad();
            ids.forEach((i) => set.add(i));
            localStorage.setItem(QT_AUTO_KEY, JSON.stringify([...set].slice(-5000)));
        } catch (e) {
            /* brak localStorage - bez zapami\u0119tywania */
        }
    }

    // lines: surowe stock.move.line z fetchPickFrom ({ id, location_dest_id }); zwraca true, gdy co\u015b zmieniono
    async function impAutoQuarantine(lines) {
        if (!pickFromCache.isIncoming || ['done', 'cancel'].includes(pickFromCache.state)) return false;
        const seen = qtAutoLoad();
        const fresh = lines
            .filter((l) => l.move_id && !seen.has(l.id))
            .map((l) => ({ id: l.id, sw: impQuarSwap(l.location_dest_id ? l.location_dest_id[1] : '') }))
            .filter((x) => x.sw);
        if (!fresh.length) return false;
        qtAutoAdd(fresh.map((x) => x.id)); // najpierw zapami\u0119tujemy - \u017cadnej p\u0119tli nawet przy b\u0142\u0119dzie
        const todo = fresh.filter((x) => !x.sw.quar);
        if (!todo.length) return false;
        try {
            await impWriteQuarTargets(todo);
            return true;
        } catch (e) {
            console.warn('[Odoo Pro] automatyczna kwarantanna nieudana', e);
            return false;
        }
    }

    async function impToggleMoveQuarantine(moveId) {
        const lines = await rpcSearchRead('stock.move.line', [['move_id', '=', moveId]], ['location_dest_id'], { order: 'id' });
        const items = lines
            .map((l) => ({ id: l.id, sw: impQuarSwap(l.location_dest_id ? l.location_dest_id[1] : '') }))
            .filter((x) => x.sw);
        if (!items.length) return 0;
        const toQuar = items.some((x) => !x.sw.quar);
        const todo = items.filter((x) => x.sw.quar !== toQuar);
        if (!todo.length) return 0;
        await impWriteQuarTargets(todo);
        return todo.length;
    }

    async function impOnQuarClick(btn) {
        if (btn.classList.contains('o_pro_busy')) return;
        const moveId = parseInt(btn.dataset.moveId, 10);
        if (!moveId) return;
        btn.classList.add('o_pro_busy');
        try {
            await impToggleMoveQuarantine(moveId);
            pickFromCache.version++;
            pickFromCache.fetchedAt = 0; // wymusza ponowne pobranie (kolumny Miejsce od\u015bwie\u017c\u0105 si\u0119 same)
            setTimeout(scan, 30);
        } catch (e) {
            console.warn('[Odoo Pro] zmiana miejsca na kwarantann\u0119 nieudana', e);
            btn.title = 'B\u0142\u0105d zapisu: ' + (e && e.message ? e.message : e);
        } finally {
            btn.classList.remove('o_pro_busy');
        }
    }

    function renderQuarLocks() {
        const moves = pickFromCache.moves;
        const open = pickFromCache.isIncoming && moves && !['done', 'cancel'].includes(pickFromCache.state);
        document.querySelectorAll('div[name="move_ids"].o_field_stock_move_one2many table.o_list_table').forEach((table) => {
            const seen = new Map(); // id produktu -> ile wierszy ju\u017c dopasowano
            table.querySelectorAll('tbody tr.o_data_row').forEach((row) => {
                const rm = row.querySelector('td.o_list_record_remove');
                const btn0 = rm && rm.querySelector('.o_pro_qt_btn');
                const del = rm && rm.querySelector('button[name="delete"]');
                const link = row.querySelector('td[name="product_id"] a[href*="/product.product/"]');
                const pm = link && link.getAttribute('href').match(/product\.product\/(\d+)/);
                let move = null;
                if (pm) {
                    const pid = parseInt(pm[1], 10);
                    const idx = seen.get(pid) || 0;
                    seen.set(pid, idx + 1);
                    move = (moves || []).filter((m) => m.productId === pid)[idx] || null;
                }
                const state = open && move ? impMoveQuarState(move.lines) : 'none';
                if (!rm || !del || state === 'none') {
                    if (btn0) btn0.remove();
                    return;
                }
                let btn = btn0;
                if (!btn) {
                    btn = document.createElement('button');
                    btn.type = 'button';
                    btn.className = 'o_pro_qt_btn';
                    btn.tabIndex = -1;
                    btn.appendChild(document.createElement('i'));
                    btn.addEventListener('click', (ev) => {
                        // nie usuwaj wiersza i nie otwieraj edycji wiersza pod spodem
                        ev.preventDefault();
                        ev.stopPropagation();
                        ev.stopImmediatePropagation();
                        impOnQuarClick(btn);
                    });
                }
                const quar = state === 'quar';
                const icon = btn.querySelector('i');
                const cls = quar ? 'fa fa-lock' : 'fa fa-unlock'; // zamkni\u0119ta = wszystko na kwarantannie
                if (icon.className !== cls) icon.className = cls;
                const title = quar
                    ? 'Wszystkie partie na kwarantannie - kliknij, aby przenie\u015b\u0107 na zwyk\u0142e miejsca'
                    : 'Kliknij, aby przenie\u015b\u0107 wszystkie partie na miejsca kwarantannowe';
                if (btn.title !== title) {
                    btn.title = title;
                    btn.setAttribute('aria-label', title);
                }
                if (btn.dataset.moveId !== String(move.id)) btn.dataset.moveId = String(move.id);
                btn.classList.toggle('o_pro_qt_on', quar);
                if (del.nextElementSibling !== btn) del.insertAdjacentElement('afterend', btn); // zaraz za koszem
            });
        });
    }

    function scanImportButton() {
        if (!pickFromCache.isIncoming) return;
        document.querySelectorAll('.modal-content').forEach((mc) => {
            if (!mc.querySelector('div[name="move_line_ids"]')) return;
            const footer = mc.querySelector('.modal-footer');
            if (!footer) return;
            const have = footer.querySelector('.o_pro_imp_btn');
            if (have) {
                if (footer.lastElementChild !== have) footer.appendChild(have); // zawsze na ko\u0144cu, po "Odrzu\u0107"
                return;
            }
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn btn-secondary o_pro_imp_btn';
            btn.textContent = 'Import';
            btn.addEventListener('click', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                impOpenOverlay(mc);
            });
            footer.appendChild(btn);
        });
    }

    // ---- Wydania / wewn\u0119trzne: "Importuj receptury" (link obok "Dodaj produkt" / "Przenie\u015b paczk\u0119" pod tabel\u0105 ruch\u00f3w) ----
    // Wklejone z Excela receptury (nag\u0142\u00f3wek: PRODUKT | INDEKS | SUROWIEC | ... [mg] | ... [g] | ... [kg]; produkt w pierwszej
    // kom\u00f3rce mo\u017ce mie\u0107 2 linie "PROD200\nNazwa" w cudzys\u0142owie) + ilo\u015b\u0107 produktu w kg dla ka\u017cdej receptury.
    // Mo\u017cna wklei\u0107 kilka receptur naraz (ka\u017cda zaczyna si\u0119 w\u0142asnym nag\u0142\u00f3wkiem) i wkleja\u0107 kolejne.
    // Ilo\u015b\u0107 surowca na 1 kg produktu bierzemy z kolumny [g] (dok\u0142adniejsza ni\u017c [kg]); wiersze bez indeksu (RAZEM, Sprawdzenie...) pomijamy.
    // Surowce bazowe (RC_BASE) pomijamy - rozpoznawane po indeksie LUB po nazwie (w recepturach zdarzaj\u0105 si\u0119 \u017ale wpisane indeksy).
    // Sumujemy surowce ze wszystkich receptur, dodajemy naddatek 10% i min. 100 g na surowiec, zaokr\u0105glamy w g\u00f3r\u0119 do 0,01 kg
    // i dodajemy jako nowe pozycje (stock.move) do otwartego transferu. Najpierw podgl\u0105d (nic nie zapisuje), potem zapis.
    const RC_OVERAGE = 0.1; // naddatek 10%
    const RC_MIN_KG = 0.1; // min. 100 g na surowiec
    const RC_BASE = [
        ['1.1-0001', 'PALASURANCE D75-50 DRY PLUS'],
        ['1.1-0002', 'KWAS SORBOWY'],
        ['1.1-0003', 'PLAZMA WO\u0141OWA'],
        ['1.1-0004', 'DRO\u017bD\u017bE BROWARNICZE'],
        ['1.1-0005', 'SKROBIA ZIEMNIACZANA'],
        ['1.1-0006', 'P\u0141ATKI ZIEMNIACZANE'],
        ['1.1-0007', 'WYT\u0141OK JAB\u0141KOWY'],
        ['1.1-0008', 'SKROBIA TAPIOKOWA'],
        ['1.1-0009', 'LECYTYNA S\u0141ONECZNIKOWA (W PROSZKU)'],
        ['1.1-0011', 'MAKUCH SIEMI\u0118 LNIANE'],
        ['1.2-0001', 'PRZECIWUTLENIACZ / PARAMEGA / LOXIDAN'],
        ['1.2-0002', 'GLICERYNA'],
        ['1.2-0003', 'OLEJ KOKOSOWY'],
        ['1.2-0004', 'OLEJ Z \u0141OSOSIA'],
    ];
    const rcNorm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLocaleUpperCase('pl');
    const RC_BASE_CODES = new Set(RC_BASE.map((x) => x[0].toLowerCase()));
    const RC_BASE_NAMES = new Set(RC_BASE.map((x) => rcNorm(x[1])));
    let rcBusy = false;

    const rcEsc = (s) =>
        String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const rcFmt = (n, d) => Number(n).toFixed(d).replace('.', ',');

    // kod receptury do nag\u0142\u00f3wka tabeli: "PROD200 \u00b7 Balto ..." -> "PROD200"; bez kodu - ca\u0142a nazwa
    function rcShort(title, i) {
        const m = /^\s*(PROD\d+)/i.exec(title || '');
        return m ? m[1].toUpperCase() : title || 'Receptura ' + (i + 1);
    }

    function rcNum(s) {
        const t = String(s == null ? '' : s).replace(/[\s\u00a0]/g, '').replace(',', '.');
        return /^\d+(\.\d+)?$/.test(t) ? parseFloat(t) : NaN;
    }

    // Wynik dla jednego surowca: suma z receptur + 10%, min. 100 g, w g\u00f3r\u0119 do 0,01 kg
    function rcAmount(kg) {
        const x = Math.max(kg * (1 + RC_OVERAGE), RC_MIN_KG);
        return +(Math.ceil(+(x * 100).toFixed(6)) / 100).toFixed(2);
    }

    // TSV z kom\u00f3rkami w cudzys\u0142owie (wielolinijkowa kom\u00f3rka "PRODUKT" z Excela / Arkuszy)
    function rcParseTsv(text) {
        const s = String(text || '').replace(/\r\n?/g, '\n');
        const rows = [];
        let row = [];
        let cur = '';
        let q = false;
        for (let i = 0; i < s.length; i++) {
            const c = s[i];
            if (q) {
                if (c === '"') {
                    if (s[i + 1] === '"') {
                        cur += '"';
                        i++;
                    } else q = false;
                } else cur += c;
            } else if (c === '"' && cur === '') q = true;
            else if (c === '\t') {
                row.push(cur);
                cur = '';
            } else if (c === '\n') {
                row.push(cur);
                rows.push(row);
                row = [];
                cur = '';
            } else cur += c;
        }
        row.push(cur);
        rows.push(row);
        return rows;
    }

    // -> { recipes: [{ title, lines: [{code,name,kg}], base: [{code,name,note}], warns: [], qty: '' }], errors: [] }
    function rcParse(text) {
        const rows = rcParseTsv(text).map((r) => r.map((x) => x.trim()));
        const recipes = [];
        const errors = [];
        let cur = null;
        let hdr = null;
        rows.forEach((c, ri) => {
            if (c.every((x) => !x)) return;
            if (/^produkt$/i.test(c[0]) && /^indeks$/i.test(c[1] || '')) {
                const gi = c.findIndex((x) => /\[g\]/i.test(x));
                const ki = c.findIndex((x) => /\[kg\]/i.test(x));
                const si = c.findIndex((x) => /^surowiec$/i.test(x));
                hdr = { name: si >= 0 ? si : 2, perKg: gi >= 0 ? gi : ki, g: gi >= 0 };
                if (hdr.perKg < 0) {
                    errors.push(`Wiersz ${ri + 1}: w nag\u0142\u00f3wku brak kolumny "ILO\u015a\u0106 NA 1 KILOGRAM [g]"`);
                    hdr = null;
                    cur = null;
                    return;
                }
                cur = { title: '', lines: [], base: [], warns: [], qty: '', sum: 0 };
                recipes.push(cur);
                return;
            }
            if (!cur || !hdr) return; // wiersze przed pierwszym nag\u0142\u00f3wkiem
            if (c[0] && !cur.title) cur.title = c[0].replace(/\s*\n\s*/g, ' \u00b7 ');
            const code = c[1] || '';
            const name = c[hdr.name] || '';
            const raw = c[hdr.perKg];
            if (!/^\d+\.\d+-\d+$/.test(code)) {
                if (name && !/^(razem|sprawdzenie)/i.test(name) && rcNum(raw) > 0) {
                    errors.push(`Wiersz ${ri + 1}: surowiec "${name}" bez indeksu (${cur.title || 'receptura'})`);
                }
                return;
            }
            const v = rcNum(raw);
            if (isNaN(v)) {
                errors.push(`Wiersz ${ri + 1}: b\u0142\u0119dna ilo\u015b\u0107 "${raw}" dla ${code} ${name}`);
                return;
            }
            const kg = hdr.g ? v / 1000 : v;
            cur.sum += kg;
            if (!(kg > 0)) return;
            const byCode = RC_BASE_CODES.has(code.toLowerCase());
            const byName = RC_BASE_NAMES.has(rcNorm(name));
            if (byCode || byName) {
                const note = byCode && byName ? '' : byCode ? 'wg indeksu (nazwa inna)' : 'wg nazwy (indeks nie zgadza si\u0119: ' + code + ')';
                cur.base.push({ code, name, note });
            } else cur.lines.push({ code, name, kg });
        });
        if (!recipes.length && !errors.length) {
            errors.push('Nie rozpoznano receptury - wklej tabel\u0119 razem z nag\u0142\u00f3wkiem (PRODUKT / INDEKS / SUROWIEC ...)');
        }
        recipes.forEach((r) => {
            const t = r.title || 'receptura';
            if (!r.lines.length) errors.push(`${t}: brak surowc\u00f3w poza bazowymi`);
            if (Math.abs(r.sum - 1) > 0.005) {
                r.warns.push(`suma sk\u0142adnik\u00f3w = ${rcFmt(r.sum, 3)} kg na 1 kg produktu (powinno by\u0107 1) - sprawd\u017a, czy wklejono ca\u0142\u0105 tabel\u0119`);
            }
            r.base.filter((b) => b.note).forEach((b) => r.warns.push(`surowiec bazowy ${b.name}: pomini\u0119ty ${b.note}`));
        });
        return { recipes, errors };
    }

    // Suma surowc\u00f3w z receptur o wpisanych ilo\u015bciach -> [{ code, name, kg, from: [tytu\u0142y] }]
    function rcAggregate(recipes) {
        const errors = [];
        const map = new Map();
        recipes.forEach((r, i) => {
            const q = rcNum(r.qty);
            if (!(q > 0)) {
                errors.push(`Receptura ${i + 1} (${r.title || '?'}): wpisz ilo\u015b\u0107 produktu w kg`);
                return;
            }
            r.lines.forEach((l) => {
                const k = l.code.toLowerCase();
                if (!map.has(k)) map.set(k, { code: l.code, name: l.name, kg: 0, per: {} });
                const it = map.get(k);
                it.kg += l.kg * q;
                it.per[i] = (it.per[i] || 0) + l.kg; // kg surowca na 1 kg produktu, osobno dla ka\u017cdej receptury
            });
        });
        return { items: [...map.values()], errors };
    }

    async function rcPlan(recipes, pickingId) {
        const agg = rcAggregate(recipes);
        if (agg.errors.length) return { errors: agg.errors };
        const [pks, moves, prods] = await Promise.all([
            rpcSearchRead('stock.picking', [['id', '=', pickingId]], ['state', 'picking_type_code', 'picking_type_id', 'location_id', 'location_dest_id', 'company_id']),
            rpcSearchRead('stock.move', [['picking_id', '=', pickingId]], ['product_id', 'product_uom_qty', 'location_id', 'location_dest_id']),
            rpcSearchRead('product.product', [['default_code', 'in', agg.items.map((x) => x.code)]], ['default_code', 'display_name', 'uom_id']),
        ]);
        const pk = pks[0];
        if (!pk) return { errors: ['Nie znaleziono transferu - zapisz go i spr\u00f3buj ponownie'] };
        if (!['internal', 'outgoing'].includes(pk.picking_type_code)) return { errors: ['Import receptur dzia\u0142a tylko w wydaniach i wewn\u0119trznych'] };
        if (['done', 'cancel'].includes(pk.state)) return { errors: ['Transfer jest zatwierdzony lub anulowany'] };

        const byCode = new Map();
        prods.forEach((p) => {
            const k = String(p.default_code || '').toLowerCase();
            byCode.set(k, byCode.has(k) ? null : p); // null = niejednoznaczny
        });
        const errors = [];
        const warnings = [];
        const items = agg.items.map((it) => {
            const p = byCode.get(it.code.toLowerCase());
            if (p === undefined) {
                errors.push(`Nie znaleziono surowca ${it.code} (${it.name}) w Odoo`);
                return null;
            }
            if (p === null) {
                errors.push(`Indeks ${it.code} jest niejednoznaczny (kilka produkt\u00f3w)`);
                return null;
            }
            const u = String(p.uom_id ? p.uom_id[1] : '').trim().toLowerCase();
            const factor = u === 'kg' ? 1 : u === 'g' ? 1000 : 0;
            if (!factor) {
                errors.push(`${it.code} ${it.name}: jednostka "${p.uom_id ? p.uom_id[1] : '?'}" nie jest obs\u0142ugiwana (tylko kg / g)`);
                return null;
            }
            const odooName = mlParseName(p.display_name).name;
            const a = rcNorm(it.name);
            const b = rcNorm(odooName);
            const note = [];
            if (a !== b && !a.includes(b) && !b.includes(a)) note.push(`nazwa w Odoo: ${odooName}`);
            const have = moves.filter((m) => m.product_id && m.product_id[0] === p.id).reduce((s, m) => s + (m.product_uom_qty || 0), 0);
            if (have) note.push(`ju\u017c w wydaniu: ${rcFmt(have, 2)} ${p.uom_id[1]}`);
            const withOver = it.kg * (1 + RC_OVERAGE);
            const qtyKg = rcAmount(it.kg);
            return {
                code: it.code,
                name: it.name,
                productId: p.id,
                productName: p.display_name,
                uomId: p.uom_id[0],
                need: it.kg,
                per: it.per,
                withOver,
                qtyKg,
                qty: +(qtyKg * factor).toFixed(4),
                minHit: withOver < RC_MIN_KG,
                note,
            };
        });
        if (errors.length) return { errors };
        recipes.forEach((r) => (r.warns || []).forEach((w) => warnings.push(`${r.title || 'receptura'}: ${w}`)));
        const base = moves[0];
        return {
            pickingId,
            pk,
            items,
            warnings,
            srcId: (base && base.location_id && base.location_id[0]) || pk.location_id[0],
            destId: (base && base.location_dest_id && base.location_dest_id[0]) || pk.location_dest_id[0],
        };
    }

    // Tworzy pozycje (jedna transakcja) i potwierdza transfer, \u017ceby nie wr\u00f3ci\u0142 do "wersji roboczej"
    async function rcApply(plan) {
        const vals = plan.items.map((it) => ({
            picking_id: plan.pickingId,
            product_id: it.productId,
            product_uom_qty: it.qty,
            product_uom: it.uomId,
            location_id: plan.srcId,
            location_dest_id: plan.destId,
            company_id: plan.pk.company_id ? plan.pk.company_id[0] : undefined,
            picking_type_id: plan.pk.picking_type_id ? plan.pk.picking_type_id[0] : undefined,
        }));
        await rpcCall('stock.move', 'create', [vals]);
        if (plan.pk.state === 'draft') return '';
        try {
            await rpcCall('stock.picking', 'action_confirm', [[plan.pickingId]]);
        } catch (e) {
            return 'Pozycje dodano, ale nie uda\u0142o si\u0119 potwierdzi\u0107 transferu: ' + (e && e.message ? e.message : e);
        }
        try {
            await rpcCall('stock.picking', 'action_assign', [[plan.pickingId]]);
        } catch (e) {
            console.warn('[Odoo Pro] import receptur: rezerwacja nieudana', e);
        }
        return '';
    }

    // Nowy (jeszcze nie zapisany) transfer: formularz zapisujemy sami, dopiero wtedy da si\u0119 doda\u0107 ruchy
    const rcIsNew = () => !!document.querySelector('.o_form_status_indicator_new_record');
    const rcPid = () => (rcIsNew() ? 0 : getPickingId());
    const rcSaveBtn = () => {
        const ind = document.querySelector('.o_form_status_indicator_buttons');
        return ind && !ind.classList.contains('invisible') ? ind.querySelector('.o_form_button_save') : null;
    };
    async function rcSaveForm() {
        const btn = rcSaveBtn();
        if (btn) btn.click();
        const t0 = Date.now();
        while (Date.now() - t0 < 10000) {
            if (!btn && rcPid()) return rcPid();
            await new Promise((r) => setTimeout(r, 200));
            if (rcPid() && !rcSaveBtn()) return rcPid();
        }
        return 0;
    }

    function rcOpenOverlay() {
        if (document.querySelector('.o_pro_rc_overlay')) return;
        const st = { recipes: [], plan: null, collapsed: false };
        const ov = document.createElement('div');
        ov.className = 'o_pro_imp_overlay o_pro_rc_overlay';
        ov.innerHTML =
            '<div class="o_pro_imp_box o_pro_rc_box">' +
            '<div class="o_pro_imp_title">Importuj receptury</div>' +
            '<textarea class="o_pro_imp_text o_pro_rc_text" rows="4" placeholder="Wklej tu tabel\u0119 receptury (Ctrl+V)"></textarea>' +
            '<div class="o_pro_rc_load"><button type="button" class="btn btn-secondary btn-sm o_pro_rc_loadbtn">Wczytaj wklejone</button></div>' +
            '<div class="o_pro_rc_lh" hidden><button type="button" class="btn btn-link o_pro_rc_ltoggle"><i class="fa fa-chevron-down"></i> <span></span></button></div>' +
            '<div class="o_pro_rc_list"></div>' +
            '<pre class="o_pro_imp_msg"></pre>' +
            '<div class="o_pro_rc_prev"></div>' +
            '<div class="o_pro_imp_bar">' +
            '<button type="button" class="btn btn-secondary o_pro_rc_cancel">Anuluj</button>' +
            '<button type="button" class="btn btn-secondary o_pro_rc_check">Sprawd\u017a</button>' +
            '<button type="button" class="btn btn-primary o_pro_rc_go" disabled>Dodaj do wydania</button>' +
            '</div></div>';
        document.body.appendChild(ov);
        const $ = (s) => ov.querySelector(s);
        const ta = $('.o_pro_rc_text');
        const list = $('.o_pro_rc_list');
        const lh = $('.o_pro_rc_lh');
        const msg = $('.o_pro_imp_msg');
        const prev = $('.o_pro_rc_prev');
        const check = $('.o_pro_rc_check');
        const go = $('.o_pro_rc_go');
        ta.focus();

        const say = (t, cls) => {
            msg.className = 'o_pro_imp_msg' + (cls ? ' ' + cls : '');
            msg.textContent = t || '';
        };
        const invalidate = () => {
            st.plan = null;
            go.disabled = true;
            prev.innerHTML = '';
        };
        // nag\u0142\u00f3wek listy receptur: zwijanie / rozwijanie (po udanym sprawdzeniu lista zwija si\u0119 sama)
        const updateHead = () => {
            lh.hidden = !st.recipes.length;
            list.hidden = st.collapsed || !st.recipes.length;
            lh.querySelector('span').textContent = `Receptury (${st.recipes.length})`;
            lh.querySelector('i').className = 'fa ' + (st.collapsed ? 'fa-chevron-right' : 'fa-chevron-down');
        };
        lh.querySelector('.o_pro_rc_ltoggle').addEventListener('click', () => {
            st.collapsed = !st.collapsed;
            updateHead();
        });
        const renderList = () => {
            list.innerHTML = st.recipes
                .map(
                    (r, i) =>
                        `<div class="o_pro_rc_card"><div class="o_pro_rc_ct">${rcEsc(r.title || 'Receptura ' + (i + 1))}` +
                        `<div class="o_pro_rc_cs">Surowce aktywne: ${r.lines.length}, Surowce bazowe: ${r.base.length}</div></div>` +
                        `<input class="form-control form-control-sm o_pro_rc_qty" data-i="${i}" inputmode="decimal" placeholder="ilo\u015b\u0107" value="${rcEsc(r.qty)}"> kg` +
                        `<button type="button" class="btn btn-link btn-sm o_pro_rc_x" data-i="${i}" title="Usu\u0144 receptur\u0119">&times;</button></div>`
                )
                .join('');
            updateHead();
        };
        const addFromText = () => {
            if (!ta.value.trim()) return;
            const r = rcParse(ta.value);
            if (r.errors.length) {
                say('Nie wczytano:\n' + r.errors.join('\n'), 'o_pro_imp_err');
                return;
            }
            r.recipes.forEach((x) => st.recipes.push(x));
            st.collapsed = false;
            ta.value = '';
            invalidate();
            renderList();
            say('');
            const empty = [...list.querySelectorAll('.o_pro_rc_qty')].find((x) => !x.value);
            if (empty) empty.focus();
        };
        ta.addEventListener('paste', () => setTimeout(addFromText, 0));
        $('.o_pro_rc_loadbtn').addEventListener('click', addFromText);
        list.addEventListener('input', (ev) => {
            const t = ev.target.closest('.o_pro_rc_qty');
            if (!t) return;
            st.recipes[+t.dataset.i].qty = t.value;
            updateHead();
            invalidate();
        });
        list.addEventListener('click', (ev) => {
            const x = ev.target.closest('.o_pro_rc_x');
            if (!x) return;
            st.recipes.splice(+x.dataset.i, 1);
            invalidate();
            renderList();
        });

        const close = () => ov.remove();
        $('.o_pro_rc_cancel').addEventListener('click', close);
        ov.addEventListener('keydown', (ev) => {
            ev.stopPropagation(); // Enter / Esc nie mog\u0105 doj\u015b\u0107 do okna Odoo pod spodem
            if (ev.key === 'Escape') close();
        });

        const renderPlan = (plan) => {
            const sum = plan.items.reduce((s, it) => s + it.qtyKg, 0);
            // kolumny z ilo\u015bci\u0105 na 1 kg [g] - po jednej na receptur\u0119 (surowiec w kilku recepturach ma wpisy w kilku kolumnach)
            const cols = st.recipes.map((r, i) => ({ i, name: rcShort(r.title, i) }));
            const hasNote = plan.items.some((it) => it.note.length);
            const rows = plan.items
                .slice()
                .sort((a, b) => a.code.localeCompare(b.code, 'pl', { numeric: true }))
                .map(
                    (it) =>
                        `<tr><td class="o_pro_rc_code">${rcEsc(it.code)}</td><td>${rcEsc(it.name)}</td>` +
                        cols.map((c) => `<td class="n">${it.per[c.i] ? rcFmt(it.per[c.i] * 1000, 3) : '<span class="o_pro_rc_dash">&ndash;</span>'}</td>`).join('') +
                        `<td class="n o_pro_rc_out">${rcFmt(it.qtyKg, 2)}</td>` +
                        (hasNote ? `<td class="o_pro_rc_note o_pro_rc_warn">${rcEsc(it.note.join('; '))}</td>` : '') +
                        '</tr>'
                )
                .join('');
            prev.innerHTML =
                '<table class="o_pro_rc_tbl"><thead><tr><th>Indeks</th><th>Surowiec</th>' +
                cols.map((c) => `<th class="n">${rcEsc(c.name)}<small>g na 1 kg</small></th>`).join('') +
                `<th class="n o_pro_rc_out">Do wydania<small>kg</small></th>${hasNote ? '<th class="o_pro_rc_notehead">Uwagi</th>' : ''}</tr></thead>` +
                `<tbody>${rows}</tbody></table>` +
                `<div class="o_pro_rc_sum">Pozycji do dodania: ${plan.items.length}, razem ${rcFmt(sum, 2)} kg</div>` +
                (plan.warnings.length ? `<div class="o_pro_rc_warn">${plan.warnings.map(rcEsc).join('<br>')}</div>` : '');
        };

        check.addEventListener('click', async () => {
            if (rcBusy) return;
            invalidate();
            if (!st.recipes.length) return say('Najpierw wklej receptury.', 'o_pro_imp_err');
            rcBusy = true;
            say('Sprawdzanie...');
            try {
                let pid = rcPid();
                if (!pid || rcSaveBtn()) {
                    say('Zapisywanie transferu...');
                    pid = await rcSaveForm();
                    if (!pid) return say('Nie uda\u0142o si\u0119 zapisa\u0107 transferu - zapisz go r\u0119cznie i spr\u00f3buj ponownie.', 'o_pro_imp_err');
                    say('Sprawdzanie...');
                }
                const plan = await rcPlan(st.recipes, pid);
                if (plan.errors) return say('Nic nie dodano:\n' + plan.errors.join('\n'), 'o_pro_imp_err');
                st.plan = plan;
                renderPlan(plan);
                st.collapsed = true; // lista receptur zwija si\u0119 po sprawdzeniu - wi\u0119cej miejsca na tabel\u0119
                updateHead();
                say('');
                go.disabled = false;
            } catch (e) {
                console.warn('[Odoo Pro] import receptur: sprawdzanie nieudane', e);
                say('B\u0142\u0105d: ' + (e && e.message ? e.message : e), 'o_pro_imp_err');
            } finally {
                rcBusy = false;
            }
        });

        go.addEventListener('click', async () => {
            if (rcBusy || !st.plan) return;
            if (rcSaveBtn()) return say('Formularz ma niezapisane zmiany - kliknij Sprawd\u017a ponownie.', 'o_pro_imp_err');
            rcBusy = true;
            go.disabled = true;
            check.disabled = true;
            say('Dodawanie...');
            try {
                const warn = await rcApply(st.plan);
                say(`Dodano pozycji: ${st.plan.items.length}.${warn ? '\n' + warn : ''} Od\u015bwie\u017canie...`, warn ? 'o_pro_imp_err' : 'o_pro_imp_ok');
                pickFromCache.version++;
                pickFromCache.fetchedAt = 0;
                setTimeout(() => location.reload(), warn ? 2500 : 700);
            } catch (e) {
                console.warn('[Odoo Pro] import receptur nieudany', e);
                say('B\u0142\u0105d, nic nie dodano: ' + (e && e.message ? e.message : e), 'o_pro_imp_err');
                go.disabled = false;
                check.disabled = false;
            } finally {
                rcBusy = false;
            }
        });
    }

    // typ i status transferu pobieramy sami (bez zale\u017cno\u015bci od cache "Skompletuj z"); od\u015bwie\u017cane co kilka sekund
    const rcMeta = { pid: 0, code: '', state: '', at: 0, busy: false, failed: false };
    function rcFetchMeta(pid) {
        if (rcMeta.busy) return;
        rcMeta.busy = true;
        rpcSearchRead('stock.picking', [['id', '=', pid]], ['picking_type_code', 'state'])
            .then((r) => {
                rcMeta.pid = pid;
                rcMeta.code = (r[0] && r[0].picking_type_code) || '';
                rcMeta.state = (r[0] && r[0].state) || '';
                rcMeta.failed = false;
            })
            .catch((e) => {
                console.warn('[Odoo Pro] import receptur: nie pobrano typu transferu', e);
                rcMeta.pid = pid;
                rcMeta.failed = true; // link zostaje, a okno i tak sprawdza typ przed zapisem
            })
            .finally(() => {
                rcMeta.at = Date.now();
                rcMeta.busy = false;
                setTimeout(scanRecipeImport, 0);
            });
    }

    // link "Importuj receptury" w wierszu pod tabel\u0105 ruch\u00f3w (wydania i wewn\u0119trzne, nie zatwierdzone)
    function scanRecipeImport() {
        const tds = [...document.querySelectorAll('div[name="move_ids"] td.o_field_x2many_list_row_add')];
        if (!tds.length) return;
        let ok;
        if (rcIsNew()) {
            // nowy transfer: typ z pola na formularzu (np. <span raw-value="internal">), zapis nast\u0105pi przy sprawdzaniu
            const el = document.querySelector('div[name="picking_type_code"] [raw-value]');
            ok = !!el && ['internal', 'outgoing'].includes(el.getAttribute('raw-value'));
        } else {
            const pid = getPickingId();
            if (pid && (rcMeta.pid !== pid || Date.now() - rcMeta.at > 4000)) {
                if (rcMeta.pid !== pid) {
                    rcMeta.code = '';
                    rcMeta.state = '';
                    rcMeta.failed = false;
                }
                rcFetchMeta(pid);
            }
            ok =
                !!pid &&
                rcMeta.pid === pid &&
                (rcMeta.failed || (['internal', 'outgoing'].includes(rcMeta.code) && !['done', 'cancel'].includes(rcMeta.state)));
        }
        tds.forEach((td) => {
            const have = td.querySelector('.o_pro_rc_link');
            if (!ok) {
                if (have) have.remove();
                return;
            }
            if (have) {
                if (td.lastElementChild !== have) td.appendChild(have);
                return;
            }
            const a = document.createElement('a');
            a.href = '#';
            a.setAttribute('role', 'button');
            a.tabIndex = 0;
            a.className = 'pe-3 o_pro_rc_link'; // bez lewego paddingu: odst\u0119p robi ju\u017c prawy padding "Przenie\u015b paczk\u0119"
            a.textContent = 'Importuj receptury';
            a.addEventListener('click', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                rcOpenOverlay();
            });
            td.appendChild(a);
        });
    }

    // ---- Okno "Szczeg\u00f3\u0142owe operacje": potwierdzenie przed usuni\u0119ciem pozycji (kosz) ----
    document.addEventListener(
        'click',
        (ev) => {
            const btn =
                ev.target.closest &&
                ev.target.closest(
                    '.modal .o_field_sml_x2_many td.o_list_record_remove button[name="delete"], ' +
                    'div[name="move_ids"].o_field_stock_move_one2many td.o_list_record_remove button[name="delete"]'
                );
            if (!btn) return;
            const row = btn.closest('tr.o_data_row');

            // Formularz transferu (tabela ruch\u00f3w): usuwamy ca\u0142y surowiec
            if (row && btn.closest('div[name="move_ids"]')) {
                const link = row.querySelector('td[name="product_id"] a.o_form_uri');
                const prodTd = row.querySelector('td[name="product_id"]');
                const prod = (link ? link.textContent : prodTd ? prodTd.textContent : '').trim();
                const mQtyTd = row.querySelector('td[name="quantity"]');
                const mDemTd = row.querySelector('td[name="product_uom_qty"]');
                const mUomTd = row.querySelector('td[name="product_uom"]');
                const mQtyInp = mQtyTd && mQtyTd.querySelector('input');
                const mQty = mQtyTd ? (mQtyInp ? mQtyInp.value : mQtyTd.textContent).trim() : '';
                const mDem = mDemTd ? mDemTd.textContent.trim() : '';
                const mUnit = mUomTd ? mUomTd.textContent.trim() : '';
                const lines = [
                    prod,
                    mDem ? `Popyt: ${mDem} ${mUnit}`.trim() : '',
                    mQty ? `Ilo\u015b\u0107: ${mQty} ${mUnit}`.trim() : '',
                ].filter(Boolean).join('\n');
                if (!window.confirm(`Na pewno usun\u0105\u0107 ten surowiec?${lines ? '\n\n' + lines : ''}`)) {
                    ev.preventDefault();
                    ev.stopPropagation();
                    ev.stopImmediatePropagation();
                }
                return;
            }

            const pickTd = row && row.querySelector('td[name="quant_id"]');
            const qtyTd = row && row.querySelector('td[name="quantity"]');
            const uomTd = row && row.querySelector('td[name="product_uom_id"]');
            const what = pickTd ? pickTd.textContent.trim() : '';
            const qtyInp = qtyTd && qtyTd.querySelector('input');
            const qty = qtyTd ? (qtyInp ? qtyInp.value : qtyTd.textContent).trim() : '';
            const unit = uomTd ? uomTd.textContent.trim() : '';
            const details = [what, qty ? `Ilo\u015b\u0107: ${qty} ${unit}`.trim() : ''].filter(Boolean).join('\n');
            const msg = `Na pewno usun\u0105\u0107 t\u0119 pozycj\u0119?${details ? '\n\n' + details : ''}`;
            if (!window.confirm(msg)) {
                ev.preventDefault();
                ev.stopPropagation();
                ev.stopImmediatePropagation();
            }
        },
        true
    );

    // ---- Okno "Szczeg\u00f3\u0142owe operacje": link do produktu otwiera si\u0119 w nowej karcie ----
    document.addEventListener(
        'click',
        (ev) => {
            const a = ev.target.closest && ev.target.closest('.modal-content a.o_form_uri[href*="/product.product/"]');
            if (!a || !a.closest('div[name="product_id"]')) return;
            const mc = a.closest('.modal-content');
            if (!mc || !mc.querySelector('div[name="move_line_ids"]')) return;
            // Odoo domy\u015blnie otwiera rekord w tej samej karcie - przejmujemy klikni\u0119cie
            ev.preventDefault();
            ev.stopPropagation();
            ev.stopImmediatePropagation();
            window.open(a.href, '_blank', 'noopener');
        },
        true
    );

    // Po zamkni\u0119ciu okna "Szczeg\u00f3\u0142owe operacje" od\u015bwie\u017camy dane od razu
    // (uniewa\u017cniamy ewentualny trwaj\u0105cy fetch i pobieramy ponownie, drugi raz po chwili dla pewno\u015bci).
    let moveDialogOpen = false;
    function watchMoveDialog() {
        const open = !!document.querySelector('.modal-content div[name="move_line_ids"]');
        if (moveDialogOpen && !open) {
            const refresh = () => {
                pickFromCache.version++;
                pickFromCache.fetchedAt = 0;
            };
            refresh();
            setTimeout(() => { refresh(); scan(); }, 700);
        }
        moveDialogOpen = open;
    }

    // ---- Wyszukiwarka w "Fluffy: Przyj\u0119cia": "Produkt" jako pierwsza podpowied\u017a ----
    function productFirstInSearch() {
        const menu = document.querySelector('.o_searchview_autocomplete');
        if (!menu) return;
        const crumb = document.querySelector('.o_list_view.o_action .o_last_breadcrumb_item span');
        if (!crumb || crumb.textContent.trim() !== 'Fluffy: Przyj\u0119cia') return;
        menu.querySelectorAll(':scope > .o-dropdown-item').forEach((item) => {
            const b = item.querySelector('a:not(.o_expand) > b');
            const isProduct = !!b && b.textContent.trim() === 'Produkt';
            if (item.hasAttribute('data-pro-first') !== isProduct) {
                if (isProduct) item.setAttribute('data-pro-first', '');
                else item.removeAttribute('data-pro-first');
            }
        });
    }

    // Enter bez nawigacji po podpowiedziach = szukaj po produkcie.
    // Odoo domy\u015blnie "fokusuje" pierwszy element w DOM (Transfer), wi\u0119c ignorujemy ten domy\u015blny fokus
    // i uznajemy wyb\u00f3r za \u015bwiadomy dopiero po u\u017cyciu strza\u0142ek / ruchu mysz\u0105 nad list\u0105.
    const setSearchNav = (on) => document.body && document.body.classList.toggle('o_pro_search_nav', on);
    document.addEventListener(
        'input',
        (ev) => {
            if (ev.target && ev.target.classList && ev.target.classList.contains('o_searchview_input')) {
                setSearchNav(false);
            }
        },
        true
    );
    document.addEventListener(
        'mousemove',
        (ev) => {
            if (ev.target.closest && ev.target.closest('.o_searchview_autocomplete')) setSearchNav(true);
        },
        true
    );
    document.addEventListener(
        'keydown',
        (ev) => {
            const t = ev.target;
            if (!t || !t.classList || !t.classList.contains('o_searchview_input')) return;
            if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
                setSearchNav(true);
                return;
            }
            if (ev.key !== 'Enter') return;
            const item = document.querySelector('.o_searchview_autocomplete [data-pro-first]');
            if (!item) return;
            if (document.body.classList.contains('o_pro_search_nav')) return;
            const link = item.querySelector('a:not(.o_expand)');
            if (!link) return;
            ev.preventDefault();
            ev.stopPropagation();
            link.click();
            setSearchNav(false);
        },
        true
    );

    // ---- Okno "Szczeg\u00f3\u0142owe operacje": zako\u0144czenie edycji wiersza po Enterze ----
    // Odoo ko\u0144czy edycj\u0119 wiersza dopiero po klikni\u0119ciu poza list\u0105 (wtedy zapisuje wiersz
    // i nie tworzy nowego). Symulujemy takie klikni\u0119cie w nag\u0142\u00f3wek okna.
    function finishRowEdit(modal, input) {
        setTimeout(() => {
            if (input && input.isConnected) input.blur();
            const away =
                modal &&
                (modal.querySelector('.modal-title') || modal.querySelector('.modal-header'));
            if (!away) return;
            ['mousedown', 'mouseup', 'click'].forEach((type) =>
                away.dispatchEvent(
                    new MouseEvent(type, { bubbles: true, cancelable: true, view: window })
                )
            );
        }, 30);
    }

    // ---- Okno "Szczeg\u00f3\u0142owe operacje": Enter w polu "Przechowuj w" (i innych many2one w tabeli)
    //      zatwierdza najwy\u017csz\u0105 podpowied\u017a (np. wpisuj\u0119 8-1-1, Enter -> wybrane S-8-1-1)
    //      i ko\u0144czy edycj\u0119 wiersza. Bez wpisywania - po prostu zatwierdza obecn\u0105 warto\u015b\u0107. ----
    const M2O_INPUT_SELECTOR = '.modal .o_field_sml_x2_many .o_field_many2one input';
    const M2O_DROPDOWN_ITEM = '.o-autocomplete--dropdown-menu .o-autocomplete--dropdown-item';
    const M2O_SETTLE_MS = 450; // tyle czekamy po ostatnim wpisanym znaku, a\u017c lista podpowiedzi si\u0119 od\u015bwie\u017cy
    const M2O_MAX_WAIT_MS = 2000;
    const m2oState = { lastInput: 0, arrowNav: false, pending: null };

    function m2oOptionLinks() {
        // pomijamy "Wyszukaj wi\u0119cej..." / "Utw\u00f3rz ..." - wybieramy tylko prawdziwe rekordy
        return [...document.querySelectorAll(M2O_DROPDOWN_ITEM)]
            .filter((li) => !li.classList.contains('o_m2o_dropdown_option'))
            .map((li) => li.querySelector('a'))
            .filter(Boolean);
    }

    function m2oPick(input) {
        const links = m2oOptionLinks();
        if (!links.length) return false;
        // je\u015bli u\u017cytkownik porusza\u0142 si\u0119 strza\u0142kami - bierzemy pod\u015bwietlon\u0105 pozycj\u0119, w przeciwnym razie pierwsz\u0105
        let link = null;
        if (m2oState.arrowNav) {
            link = links.find((a) => a.classList.contains('ui-state-active') || a.getAttribute('aria-selected') === 'true');
        }
        (link || links[0]).click();
        m2oState.arrowNav = false;
        return true;
    }

    function m2oConfirmWhenReady(input) {
        if (m2oState.pending) clearInterval(m2oState.pending);
        const modal = input.closest('.modal');
        const started = Date.now();
        m2oState.pending = setInterval(() => {
            const now = Date.now();
            if (!input.isConnected || now - started > M2O_MAX_WAIT_MS) {
                clearInterval(m2oState.pending);
                m2oState.pending = null;
                // brak podpowiedzi - i tak ko\u0144czymy edycj\u0119, \u017ceby Enter nic innego nie robi\u0142
                if (modal && modal.isConnected) finishRowEdit(modal, input);
                return;
            }
            // wci\u0105\u017c trwa pisanie / od\u015bwie\u017canie podpowiedzi
            if (now - m2oState.lastInput < M2O_SETTLE_MS) return;
            if (m2oPick(input)) {
                clearInterval(m2oState.pending);
                m2oState.pending = null;
                // dajemy Odoo chwil\u0119 na zapisanie wybranej warto\u015bci, potem ko\u0144czymy edycj\u0119 wiersza
                setTimeout(() => finishRowEdit(modal, input), 150);
            }
        }, 50);
    }

    document.addEventListener(
        'input',
        (ev) => {
            const t = ev.target;
            if (t && t.matches && t.matches(M2O_INPUT_SELECTOR)) {
                m2oState.lastInput = Date.now();
                m2oState.arrowNav = false;
            }
        },
        true
    );
    document.addEventListener(
        'keydown',
        (ev) => {
            const t = ev.target;
            if (!t || !t.matches || !t.matches(M2O_INPUT_SELECTOR)) return;
            if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
                m2oState.arrowNav = true;
                return;
            }
            if (ev.key !== 'Enter' || ev.isComposing) return;

            // Enter zawsze przejmujemy - inaczej Odoo przechodzi do nowej pozycji ("Dodaj pozycj\u0119")
            ev.preventDefault();
            ev.stopPropagation();
            ev.stopImmediatePropagation();

            const hasDropdown = !!document.querySelector(M2O_DROPDOWN_ITEM);
            const typedRecently = Date.now() - m2oState.lastInput < M2O_MAX_WAIT_MS;
            if (hasDropdown || typedRecently) {
                m2oConfirmWhenReady(t);
            } else {
                // nic nie wpisywano - zatwierdzamy obecn\u0105 warto\u015b\u0107
                finishRowEdit(t.closest('.modal'), t);
            }
        },
        true
    );

    // ---- Okno "Szczeg\u00f3\u0142owe operacje": wyj\u015bcie z pola "Przechowuj w" po wpisaniu tekstu ----
    // Gdy na li\u015bcie podpowiedzi jest istniej\u0105ca lokalizacja (a nie tylko "Utw\u00f3rz ..."), wybieramy
    // najwy\u017cej pod\u015bwietlon\u0105, zamiast pozwoli\u0107 Odoo cofn\u0105\u0107 wpisany tekst.
    const LOC_INPUT_SELECTOR = '.modal .o_field_sml_x2_many td[name="location_dest_id"] input';
    const locTyped = new WeakSet();

    document.addEventListener(
        'input',
        (ev) => {
            const t = ev.target;
            if (t && t.matches && t.matches(LOC_INPUT_SELECTOR)) locTyped.add(t);
        },
        true
    );
    // zdarzenie blur nie propaguje w g\u00f3r\u0119, ale faza przechwytywania dzia\u0142a - jeste\u015bmy przed obs\u0142ug\u0105 Odoo
    document.addEventListener(
        'blur',
        (ev) => {
            const t = ev.target;
            if (!t || !t.matches || !t.matches(LOC_INPUT_SELECTOR)) return;
            if (!locTyped.has(t)) return;
            locTyped.delete(t);
            // klik w sam\u0105 podpowied\u017a obs\u0142uguje Odoo
            const rt = ev.relatedTarget;
            if (rt && rt.closest && rt.closest('.o-autocomplete--dropdown-menu')) return;
            if (!t.value.trim()) return;
            // podpowiedzi musz\u0105 by\u0107 ju\u017c od\u015bwie\u017cone po ostatnim wpisanym znaku
            if (Date.now() - m2oState.lastInput < 350) return;
            const links = m2oOptionLinks();
            if (!links.length) return;
            const link = links.find((a) => a.classList.contains('ui-state-active')) || links[0];
            link.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, view: window }));
            link.click();
        },
        true
    );

    // ---- Okno "Szczeg\u00f3\u0142owe operacje": Enter w pozosta\u0142ych polach tekstowych wiersza (np. "Ilo\u015b\u0107")
    //      tylko zatwierdza wpisan\u0105 warto\u015b\u0107 i ko\u0144czy edycj\u0119 wiersza. ----
    const ROW_INPUT_SELECTOR = '.modal .o_field_sml_x2_many tr.o_data_row input';
    document.addEventListener(
        'keydown',
        (ev) => {
            if (ev.key !== 'Enter' || ev.isComposing) return;
            const t = ev.target;
            if (!t || !t.matches || !t.matches(ROW_INPUT_SELECTOR)) return;
            // pola many2one maj\u0105 w\u0142asn\u0105 obs\u0142ug\u0119 (wy\u017cej)
            if (t.closest('.o_field_many2one')) return;
            if (t.type === 'checkbox' || t.type === 'button') return;

            ev.preventDefault();
            ev.stopPropagation();
            ev.stopImmediatePropagation();

            // zatwierdzamy warto\u015b\u0107 w rekordzie, potem ko\u0144czymy edycj\u0119 wiersza
            t.dispatchEvent(new Event('change', { bubbles: true }));
            finishRowEdit(t.closest('.modal'), t);
        },
        true
    );

    // ---- Formularz produktu: od razu przejd\u017a do stref magazynowych (jak klik w "Ilo\u015b\u0107 na stanie") ----
    // Zbi\u00f3r zapobiega p\u0119tli: po powrocie z listy stan\u00f3w (breadcrumb) formularz zostaje otwarty.
    // Czy\u015bcimy go, gdy u\u017cytkownik jest na g\u0142\u00f3wnym widoku (bez breadcrumba "wstecz"), np. li\u015bcie produkt\u00f3w.
    const quantRedirected = new Set();
    let quantPendingUntil = 0;
    // Cofni\u0119cie (strza\u0142ka urz\u0105dzenia / przycisk wstecz Odoo) z listy stan\u00f3w do formularza produktu:
    // przez chwil\u0119 NIE przekierowujemy ponownie do stref magazynowych, inaczej nie da si\u0119 wyj\u015b\u0107 z produktu.
    let quantBackUntil = 0;
    function markQuantBack() {
        quantBackUntil = Date.now() + 4000;
        setQuantPending(false);
    }
    window.addEventListener('popstate', markQuantBack);
    document.addEventListener(
        'click',
        (ev) => {
            if (ev.target.closest && ev.target.closest('.o_back_button, .breadcrumb-item')) markQuantBack();
        },
        true
    );

    function setQuantPending(on) {
        document.body.classList.toggle('o_pro_quant_pending', on);
        if (!on) quantPendingUntil = 0;
    }

    // Klik w kafelek produktu (kanban): od tej chwili ukrywamy formularz, kt\u00f3ry si\u0119 otworzy
    function onProductCardClick(ev) {
        const rec = ev.target.closest && ev.target.closest('.o_kanban_view.o_action article.o_kanban_record');
        if (!rec || !rec.querySelector('[name="is_favorite"]')) return;
        quantRedirected.clear();
        quantBackUntil = 0;
        quantPendingUntil = Date.now() + 5000;
        document.body.classList.add('o_pro_quant_pending');
    }

    function redirectProductToQuants() {
        if (quantPendingUntil) {
            const form = document.querySelector('.o_form_view.o_action');
            const hasLink = form && form.querySelector('a[name="action_open_quants"]');
            if (
                Date.now() > quantPendingUntil ||
                document.querySelector('.o_inventory_report_list_view') ||
                (form && form.querySelector('.o_form_renderer') && !hasLink)
            ) {
                setQuantPending(false);
            }
        }
        const link = document.querySelector(
            '.o_form_view.o_action a[name="action_open_quants"]'
        );
        if (!link || link.closest('.modal')) {
            // czy\u015bcimy dopiero, gdy faktycznie wida\u0107 list\u0119/kanban produkt\u00f3w (bez breadcrumba) - nie w trakcie \u0142adowania formularza
            if (
                document.querySelector('.o_kanban_view.o_action, .o_list_view.o_action') &&
                !document.querySelector('.o_form_view.o_action') &&
                !document.querySelector('.o_action .o_back_button')
            ) {
                quantRedirected.clear();
            }
            return;
        }
        const key = location.pathname;
        if (quantRedirected.has(key)) return;
        quantRedirected.add(key);
        if (Date.now() < quantBackUntil) return; // wr\u00f3cili\u015bmy tu cofni\u0119ciem - zostajemy na formularzu produktu
        link.click();
    }

    // Navbar: "Skaner Kod\u00f3w Pro" -> "Skaner"
    function renameNavbarScanner() {
        document
            .querySelectorAll(
                '.o_main_navbar [data-menu-xmlid="perp_barcode_camera.menu_barcode_camera_scanner"], ' +
                '.o_app_menu_sidebar [data-menu-xmlid="perp_barcode_camera.menu_barcode_camera_scanner"]'
            )
            .forEach((el) => {
                const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
                let n;
                while ((n = w.nextNode())) {
                    if (n.nodeValue.trim() === 'Skaner Kod\u00f3w Pro') n.nodeValue = 'Skaner';
                }
            });
    }

    // Menu mobilne: przycisk zamykania w nag\u0142\u00f3wku (klika oryginalny, ukryty krzy\u017cyk Odoo)
    function ensureSidebarCloseButton() {
        document.querySelectorAll('.o_app_menu_sidebar img.o_app_icon').forEach((img) => {
            const head = img.parentElement;
            if (!head || head.querySelector(':scope > .o_pro_sidebar_close')) return;
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'o_pro_sidebar_close oi oi-close';
            btn.title = 'Zamknij menu';
            btn.setAttribute('aria-label', 'Zamknij menu');
            btn.addEventListener('click', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                const orig = document.querySelector('.o_app_menu_sidebar .o_sidebar_close');
                if (orig) orig.click();
            });
            head.appendChild(btn);
        });
    }

    // Menu mobilne: zwijalne kategorie, stan w localStorage
    const SIDEBAR_STATE_KEY = 'odooPro.sidebarExpanded'; // domy\u015blnie wszystko zwini\u0119te
    const SIDEBAR_CAT_SELECTOR = '.o_app_menu_sidebar li > div[data-menu-xmlid]';

    function loadSidebarState() {
        try {
            return JSON.parse(localStorage.getItem(SIDEBAR_STATE_KEY)) || {};
        } catch (e) {
            return {};
        }
    }

    function saveSidebarState(state) {
        try {
            localStorage.setItem(SIDEBAR_STATE_KEY, JSON.stringify(state));
        } catch (e) { /* brak dost\u0119pu do storage - stan tylko na czas sesji */ }
    }

    function scanSidebarCategories() {
        const heads = document.querySelectorAll(SIDEBAR_CAT_SELECTOR);
        if (!heads.length) return;
        const state = loadSidebarState();
        heads.forEach((head) => {
            const next = head.nextElementSibling;
            if (!next || next.tagName !== 'UL') return;
            head.classList.add('o_pro_cat');
            const collapsed = !state[head.dataset.menuXmlid];
            if (head.classList.contains('o_pro_cat_collapsed') !== collapsed) {
                head.classList.toggle('o_pro_cat_collapsed', collapsed);
            }
        });
    }

    document.addEventListener(
        'click',
        (ev) => {
            const head = ev.target.closest && ev.target.closest(SIDEBAR_CAT_SELECTOR);
            if (!head || !head.classList.contains('o_pro_cat')) return;
            ev.preventDefault();
            ev.stopPropagation();
            const collapsed = !head.classList.contains('o_pro_cat_collapsed');
            head.classList.toggle('o_pro_cat_collapsed', collapsed);
            const state = loadSidebarState();
            if (collapsed) delete state[head.dataset.menuXmlid];
            else state[head.dataset.menuXmlid] = true;
            saveSidebarState(state);
        },
        true
    );

    // ---- Tabela ruch\u00f3w: w\u0142asne sortowanie kolumn "Produkt" (sama nazwa, bez kodu w nawiasie)
    //      i "Numery seryjne" ("lokalizacja - partia") ----
    // Odoo sortuje produkty po pe\u0142nej nazwie z kodem [1.1-0010], a kolumna numer\u00f3w seryjnych (many2many)
    // w og\u00f3le nie jest sortowalna, wi\u0119c sortujemy wiersze w DOM po tek\u015bcie.
    // Klikni\u0119cia: rosn\u0105co -> malej\u0105co -> kolejno\u015b\u0107 oryginalna. Sortowanie jest utrzymywane po przerysowaniach.
    const LOT_TABLE_SEL = 'div[name="move_ids"].o_field_stock_move_one2many table.o_list_table';
    const lotOrigIdx = new WeakMap(); // wiersz -> pozycja w oryginalnej kolejno\u015bci
    let lotSortCol = null; // 'product_id' | 'lot_ids'
    let lotSortDir = null; // 'asc' | 'desc' | null
    let lotRestore = false; // przywr\u00f3\u0107 oryginaln\u0105 kolejno\u015b\u0107 po wy\u0142\u0105czeniu sortowania

    function lotRowKey(row, col) {
        if (col === 'product_id') {
            const td = row.querySelector('td[name="product_id"]');
            if (!td) return '';
            const a = td.querySelector('a.o_form_uri');
            return (a ? a.textContent : td.textContent).replace(/^\s*\[[^\]]*\]\s*/, '').trim();
        }
        const td = row.querySelector('td[name="lot_ids"]');
        if (!td) return '';
        return [...td.querySelectorAll('.o_tag_badge_text')]
            .map((e) => e.textContent.trim())
            .join(', ');
    }

    function applyRowOrder(tbody, rows, sorted) {
        if (sorted.every((r, i) => r === rows[i])) return;
        const anchor = tbody.querySelector(':scope > tr:not(.o_data_row)');
        sorted.forEach((r) => tbody.insertBefore(r, anchor));
    }

    function scanLotSort() {
        let restored = false;
        document.querySelectorAll(LOT_TABLE_SEL).forEach((table) => {
            const isRecv = table.classList.contains('o_pro_recv_table');
            const cols = isRecv ? ['product_id'] : ['product_id', 'lot_ids'];
            let any = false;
            cols.forEach((col) => {
                const th = table.querySelector(`thead th[data-name="${col}"]`);
                if (!th) return;
                any = true;
                if (!th.classList.contains('o_pro_lot_sortable')) th.classList.add('o_pro_lot_sortable');
                let ic = th.querySelector('.o_pro_lot_sort_icon');
                if (!ic) {
                    ic = document.createElement('i');
                    (th.querySelector(':scope > div') || th).appendChild(ic);
                }
                const act = lotSortCol === col ? lotSortDir : null;
                const iconCls =
                    'o_pro_lot_sort_icon fa ms-1 ' +
                    (act === 'asc' ? 'fa-sort-asc o_pro_active' : act === 'desc' ? 'fa-sort-desc o_pro_active' : 'fa-sort');
                if (ic.className !== iconCls) ic.className = iconCls;

                // liczba produkt\u00f3w (wierszy) w nag\u0142\u00f3wku: "Produkt (28)"
                if (col === 'product_id') {
                    const label = th.querySelector(':scope > div > span:first-child');
                    if (label) {
                        const n = table.querySelectorAll('tbody > tr.o_data_row').length;
                        let cnt = label.querySelector(':scope > .o_pro_prod_count');
                        if (!n) {
                            if (cnt) cnt.remove();
                        } else {
                            if (!cnt) {
                                cnt = document.createElement('span');
                                cnt.className = 'o_pro_prod_count ms-1';
                                label.appendChild(cnt);
                            }
                            const txt = `(${n})`;
                            if (cnt.textContent !== txt) cnt.textContent = txt;
                        }
                    }
                }
            });
            if (!any) return;

            const tbody = table.querySelector('tbody');
            if (!tbody) return;
            const rows = [...tbody.querySelectorAll(':scope > tr.o_data_row')];
            // wiersz w trakcie edycji - nie ruszamy kolejno\u015bci
            if (rows.some((r) => r.classList.contains('o_selected_row') || r.querySelector('input:not([type="checkbox"])'))) return;

            if (!lotSortDir || !cols.includes(lotSortCol)) {
                if (lotRestore) {
                    const big = Number.MAX_SAFE_INTEGER;
                    const sorted = rows
                        .map((r, i) => ({ r, k: lotOrigIdx.has(r) ? lotOrigIdx.get(r) : big, i }))
                        .sort((a, b) => a.k - b.k || a.i - b.i)
                        .map((x) => x.r);
                    applyRowOrder(tbody, rows, sorted);
                    restored = true;
                }
                // pozycje zapami\u0119tujemy tylko z aktualnego (oryginalnego) uk\u0142adu
                const cur = [...tbody.querySelectorAll(':scope > tr.o_data_row')];
                cur.forEach((r, i) => lotOrigIdx.set(r, i));
                return;
            }

            const dir = lotSortDir === 'desc' ? -1 : 1;
            const sorted = rows
                .map((r, i) => ({ r, k: lotRowKey(r, lotSortCol), i }))
                .sort((a, b) => {
                    if (!a.k && !b.k) return a.i - b.i;
                    if (!a.k) return 1; // puste zawsze na ko\u0144cu
                    if (!b.k) return -1;
                    const c = a.k.localeCompare(b.k, 'pl', { numeric: true, sensitivity: 'base' });
                    return c ? c * dir : a.i - b.i;
                })
                .map((x) => x.r);
            applyRowOrder(tbody, rows, sorted);
        });
        if (restored) lotRestore = false;
    }

    document.addEventListener(
        'click',
        (ev) => {
            const t = ev.target;
            if (!t || !t.closest) return;
            const th = t.closest('div[name="move_ids"] th.o_pro_lot_sortable');
            if (th) {
                if (t.closest('.o_resize')) return;
                // nie pozwalamy Odoo posortowa\u0107 po swojemu (np. po pe\u0142nej nazwie z kodem)
                ev.preventDefault();
                ev.stopPropagation();
                ev.stopImmediatePropagation();
                const col = th.dataset.name;
                if (lotSortCol !== col || !lotSortDir) {
                    lotSortCol = col;
                    lotSortDir = 'asc';
                } else if (lotSortDir === 'asc') {
                    lotSortDir = 'desc';
                } else {
                    lotSortDir = null;
                    lotSortCol = null;
                    lotRestore = true;
                }
                scanLotSort();
                return;
            }
            // klikni\u0119cie w natywny nag\u0142\u00f3wek sortowania (tak\u017ce wy\u0142\u0105czenie sortowania): zapominamy
            // zapami\u0119tany porz\u0105dek, \u017ceby keepX2ManySort nie w\u0142\u0105cza\u0142 go z powrotem
            const nativeTh = t.closest('.o_field_x2many th.o_column_sortable');
            if (nativeTh) {
                const w = nativeTh.closest('.o_field_widget[name]');
                if (w) {
                    const f = w.getAttribute('name');
                    sortMemory.delete(f);
                    sortUserTouch.set(f, Date.now());
                }
            }
            // sortowanie po innej kolumnie (Odoo) wy\u0142\u0105cza nasze
            if (lotSortDir && t.closest('div[name="move_ids"] th.o_column_sortable')) {
                lotSortDir = null;
                lotSortCol = null;
                lotRestore = false;
            }
        },
        true
    );

    // ---- Okno "Dodaj pozycj\u0119" (wyb\u00f3r stanu magazynowego): kolumna "Data wa\u017cno\u015bci" ----
    // Daty pobieramy z partii (stock.lot) produktu otwartego w oknie "Szczeg\u00f3\u0142owe operacje" pod spodem.
    const expCache = new Map(); // id produktu -> { map: Map(nazwa partii -> data), loading, failed }

    function loadLotExpirations(pid) {
        let st = expCache.get(pid);
        if (st) return st;
        st = { map: null, loading: true, failed: false };
        expCache.set(pid, st);
        rpcSearchRead('stock.lot', [['product_id', '=', pid]], ['name', 'expiration_date'])
            .then((list) => {
                st.map = new Map(list.map((l) => [l.name, formatServerDate(l.expiration_date)]));
            })
            .catch((e) => {
                st.failed = true;
                console.warn('[Odoo Pro] nie uda\u0142o si\u0119 pobra\u0107 dat wa\u017cno\u015bci partii', e);
            })
            .finally(() => {
                st.loading = false;
                scan();
            });
        return st;
    }

    // Daty pobieramy z g\u00f3ry, ju\u017c po otwarciu okna "Szczeg\u00f3\u0142owe operacje" (zanim u\u017cytkownik kliknie
    // "Dodaj pozycj\u0119"), dzi\u0119ki czemu w nowym oknie s\u0105 od razu, bez op\u00f3\u017anienia.
    function prefetchLotExpirations() {
        document.querySelectorAll('.modal-content').forEach((m) => {
            if (!m.querySelector('div[name="move_line_ids"]')) return;
            const link = m.querySelector('div[name="product_id"] a[href*="/product.product/"]');
            const pm = link && link.getAttribute('href').match(/product\.product\/(\d+)/);
            if (pm) loadLotExpirations(parseInt(pm[1], 10));
        });
    }

    const expSort = new WeakMap(); // okno -> { dir: 'asc' | 'desc' | null, restore }
    const expOrigIdx = new WeakMap(); // wiersz -> pozycja w oryginalnej kolejno\u015bci

    function scanSelectDialogs() {
        const dialogs = document.querySelectorAll('.o_select_create_dialog_content');
        if (!dialogs.length) {
            // cache czy\u015bcimy dopiero po zamkni\u0119ciu tak\u017ce okna szczeg\u00f3\u0142\u00f3w (przy kolejnym otwarciu \u015bwie\u017ce daty)
            if (expCache.size && !document.querySelector('.modal-content div[name="move_line_ids"]')) {
                expCache.clear();
            }
            return;
        }
        dialogs.forEach((mc) => {
            const table = mc.querySelector('table.o_list_table');
            const headRow = table && table.querySelector('thead tr');
            const lotTh = headRow && headRow.querySelector('th[data-name="lot_id"]');
            if (!lotTh || !headRow.querySelector('th[data-name="available_quantity"]')) return;

            // produkt z okna "Szczeg\u00f3\u0142owe operacje" otwartego pod spodem
            const under = [...document.querySelectorAll('.modal-content')]
                .filter((m) => m !== mc && m.querySelector('div[name="move_line_ids"]'))
                .pop();
            const link = under && under.querySelector('div[name="product_id"] a[href*="/product.product/"]');
            const pm = link && link.getAttribute('href').match(/product\.product\/(\d+)/);
            if (!pm) return;
            const st = loadLotExpirations(parseInt(pm[1], 10));

            let ss = expSort.get(mc);
            if (!ss) expSort.set(mc, (ss = { dir: null, restore: false }));

            // nag\u0142\u00f3wek (sortowalny po klikni\u0119ciu)
            let th = headRow.querySelector('th.o_pro_exp_th');
            if (!th) {
                th = document.createElement('th');
                th.className = 'align-middle o_pro_exp_th';
                lotTh.after(th);
            } else if (th.previousElementSibling !== lotTh) {
                lotTh.after(th);
            }
            let lab = th.querySelector(':scope > span');
            if (!lab) {
                th.textContent = '';
                lab = document.createElement('span');
                lab.textContent = 'Data wa\u017cno\u015bci';
                th.appendChild(lab);
            }
            let ic = th.querySelector(':scope > .o_pro_exp_sort_icon');
            if (!ic) {
                ic = document.createElement('i');
                th.appendChild(ic);
            }
            const iconCls =
                'o_pro_exp_sort_icon fa ms-1 ' +
                (ss.dir === 'asc' ? 'fa-sort-asc o_pro_active' : ss.dir === 'desc' ? 'fa-sort-desc o_pro_active' : 'fa-sort');
            if (ic.className !== iconCls) ic.className = iconCls;

            // kom\u00f3rki z dat\u0105
            table.querySelectorAll('tbody tr.o_data_row').forEach((row) => {
                const lotTd = row.querySelector('td[name="lot_id"]');
                if (!lotTd) return;
                const lot = lotTd.textContent.trim();
                const val = st.map ? st.map.get(lot) || '' : '';
                const key = val ? val.split('.').reverse().join('-') : ''; // rrrr-mm-dd do sortowania
                let td = row.querySelector('td.o_pro_exp_td');
                if (!td) {
                    td = document.createElement('td');
                    td.className = 'o_data_cell o_pro_exp_td';
                    lotTd.after(td);
                } else if (td.previousElementSibling !== lotTd) {
                    lotTd.after(td);
                }
                if (td.textContent !== val) td.textContent = val;
                if (td.dataset.proKey !== key) td.dataset.proKey = key;
            });

            // sortowanie po dacie wa\u017cno\u015bci (kolejno\u015b\u0107 wierszy w DOM)
            const tbody = table.querySelector('tbody');
            if (tbody) {
                const rows = [...tbody.querySelectorAll(':scope > tr.o_data_row')];
                if (!ss.dir) {
                    if (ss.restore) {
                        const big = Number.MAX_SAFE_INTEGER;
                        const sorted = rows
                            .map((r, i) => ({ r, i, k: expOrigIdx.has(r) ? expOrigIdx.get(r) : big }))
                            .sort((x, y) => x.k - y.k || x.i - y.i)
                            .map((x) => x.r);
                        applyRowOrder(tbody, rows, sorted);
                        ss.restore = false;
                    }
                    // pozycje zapami\u0119tujemy tylko z aktualnego (oryginalnego) uk\u0142adu
                    [...tbody.querySelectorAll(':scope > tr.o_data_row')].forEach((r, i) => expOrigIdx.set(r, i));
                } else {
                    const dir = ss.dir === 'desc' ? -1 : 1;
                    const keyOf = (r) => {
                        const td = r.querySelector('td.o_pro_exp_td');
                        return (td && td.dataset.proKey) || '';
                    };
                    const sorted = rows
                        .map((r, i) => ({ r, i, k: keyOf(r) }))
                        .sort((x, y) => {
                            if (!x.k && !y.k) return x.i - y.i;
                            if (!x.k) return 1; // bez daty zawsze na ko\u0144cu
                            if (!y.k) return -1;
                            const c = x.k < y.k ? -1 : x.k > y.k ? 1 : 0;
                            return c ? c * dir : x.i - y.i;
                        })
                        .map((x) => x.r);
                    applyRowOrder(tbody, rows, sorted);
                }
            }

            // wiersze pomocnicze (stopka, "Dodaj...") musz\u0105 obj\u0105\u0107 now\u0105 kolumn\u0119
            const hiddenCols = headRow.querySelectorAll('th[data-name="package_id"], th[data-name="owner_id"]').length;
            table.querySelectorAll('tbody td[colspan], tfoot td[colspan]').forEach((td) => {
                if (!td.dataset.proBase) td.dataset.proBase = String(td.colSpan);
                const want = parseInt(td.dataset.proBase, 10) + 1 - hiddenCols;
                if (td.colSpan !== want) td.colSpan = want;
            });
        });
    }

    document.addEventListener(
        'click',
        (ev) => {
            const t = ev.target;
            if (!t || !t.closest) return;
            const th = t.closest('.o_select_create_dialog_content th.o_pro_exp_th');
            if (th) {
                if (t.closest('.o_resize')) return;
                ev.preventDefault();
                ev.stopPropagation();
                ev.stopImmediatePropagation();
                const mc = th.closest('.o_select_create_dialog_content');
                let ss = expSort.get(mc);
                if (!ss) expSort.set(mc, (ss = { dir: null, restore: false }));
                if (!ss.dir) {
                    ss.dir = 'asc';
                } else if (ss.dir === 'asc') {
                    ss.dir = 'desc';
                } else {
                    ss.dir = null;
                    ss.restore = true;
                }
                scanSelectDialogs();
                return;
            }
            // sortowanie po innej kolumnie (Odoo) wy\u0142\u0105cza nasze
            const nat = t.closest('.o_select_create_dialog_content th.o_column_sortable');
            if (nat) {
                const ss = expSort.get(nat.closest('.o_select_create_dialog_content'));
                if (ss) {
                    ss.dir = null;
                    ss.restore = false;
                }
            }
        },
        true
    );

    // ---- Kanban "Wewn\u0119trzne": kafelki jak w demie ----
    const intCache = new Map(); // nazwa -> { state, data }
    const intInFlight = new Set();
    const intFailed = new Set(); // nazwy, dla kt\u00f3rych nie uda\u0142o si\u0119 pobra\u0107 danych (bez p\u0119tli ponowie\u0144)

    function intFmtDate(str) {
        if (!str) return '';
        const d = new Date(str.replace(' ', 'T') + 'Z');
        if (isNaN(d)) return '';
        const p = (n) => String(n).padStart(2, '0');
        return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}`;
    }

    function intEsc(t) {
        const d = document.createElement('div');
        d.textContent = t == null ? '' : String(t);
        return d.innerHTML;
    }

    function renderInternalCard(rec, info) {
        const { name, state, label, shortDate } = info;
        const d = info.data;
        const cls = state === 'assigned' ? 'pi_assigned'
            : state === 'done' ? 'pi_done'
            : state === 'cancel' ? 'pi_cancel' : 'pi_neutral';
        const from = d.location_id ? d.location_id[1] : '';
        const to = d.location_dest_id ? d.location_dest_id[1] : '';
        const date = intFmtDate(state === 'done' ? (d.date_done || d.scheduled_date) : d.scheduled_date);
        const dateFrom = state === 'done' && date ? `<p class="pi_date">${date}</p>` : '';
        const dateTo = state !== 'done' && date ? `<p class="pi_date">${date}</p>` : '';
        const origin = d.origin
            ? `<span><i class="fa fa-link" aria-hidden="true"></i>${intEsc(d.origin)}</span>`
            : '<span></span>';
        const sig = [name, state, label, shortDate, from, to, date, d.origin].join('|');

        let card = rec.querySelector(':scope > .o_pro_int_card');
        if (card && card.dataset.sig === sig) {
            if (rec.getAttribute('data-pro-int') !== 'ready') rec.setAttribute('data-pro-int', 'ready');
            return;
        }
        if (!card) {
            card = document.createElement('div');
            rec.appendChild(card);
        }
        card.className = `o_pro_int_card ${cls}`;
        card.dataset.sig = sig;
        card.innerHTML =
            `<div class="pi_head">` +
            `<span class="pi_star_spacer"></span>` +
            `<span class="pi_name">${intEsc(name)}</span>` +
            `<span class="pi_badge">${intEsc(label)}</span></div>` +
            `<div class="pi_route">` +
            `<div class="pi_loc"><p class="pi_lbl">Z</p><p class="pi_val">${intEsc(from).replace(/\//g, '/<wbr>')}</p>${dateFrom}</div>` +
            `<i class="fa fa-arrow-right pi_arrow" aria-hidden="true"></i>` +
            `<div class="pi_loc"><p class="pi_lbl">Do</p><p class="pi_val">${intEsc(to).replace(/\//g, '/<wbr>')}</p>${dateTo}</div>` +
            `</div>` +
            `<div class="pi_foot">${origin}<span><i class="fa fa-calendar-o" aria-hidden="true"></i>${intEsc(shortDate)}</span></div>`;
        rec.setAttribute('data-pro-int', 'ready');
    }

    // Wst\u0119pne pobranie wyda\u0144 wewn\u0119trznych (zanim kanban si\u0119 wyrenderuje), \u017ceby kafelki od razu by\u0142y w nowym uk\u0142adzie
    const INT_FIELDS = ['name', 'state', 'priority', 'location_id', 'location_dest_id', 'scheduled_date', 'date_done', 'origin'];
    function prefetchInternalPickings() {
        rpcSearchRead('stock.picking', [['name', 'ilike', '/INT/']], INT_FIELDS, { order: 'id desc', limit: 500 })
            .then((rows) => {
                rows.forEach((r) => intCache.set(r.name, { state: r.state, data: r }));
                scanInternalKanban();
            })
            .catch((e) => console.warn('[Odoo Pro] internal prefetch failed', e));
    }

    function scanInternalKanban() {
        const need = [];
        document.querySelectorAll('.o_kanban_view.o_action article.o_kanban_record').forEach((rec) => {
            const nameEl = rec.querySelector(':scope > div span.fw-bold.fs-5');
            if (!nameEl) return;
            const name = nameEl.textContent.trim();
            if (!/\/INT\/\d+/.test(name) || intFailed.has(name)) return;
            const badge = rec.querySelector('[name="state"] .badge');
            const state = badge ? (badge.getAttribute('raw-value') || '') : '';
            const label = badge ? badge.textContent.trim() : '';
            const dateEl = rec.querySelector('footer .ms-auto > span');
            const shortDate = dateEl ? dateEl.textContent.trim() : '';
            const hit = intCache.get(name);
            if (hit && hit.state === state) {
                renderInternalCard(rec, { name, state, label, shortDate, data: hit.data });
            } else {
                // dane jeszcze nie pobrane (albo zmieni\u0142 si\u0119 status) - chowamy orygina\u0142 do czasu odpowiedzi
                if (!rec.hasAttribute('data-pro-int')) rec.setAttribute('data-pro-int', 'loading');
                if (!intInFlight.has(name)) need.push(name);
            }
        });
        if (!need.length) return;
        need.forEach((n) => intInFlight.add(n));
        rpcSearchRead(
            'stock.picking',
            [['name', 'in', need]],
            ['name', 'state', 'priority', 'location_id', 'location_dest_id', 'scheduled_date', 'date_done', 'origin']
        )
            .then((rows) => {
                rows.forEach((r) => intCache.set(r.name, { state: r.state, data: r }));
                need.forEach((n) => { if (!rows.some((r) => r.name === n)) intFailed.add(n); });
            })
            .catch((e) => {
                console.warn('[Odoo Pro] internal kanban fetch failed', e);
                need.forEach((n) => intFailed.add(n));
                // w razie b\u0142\u0119du poka\u017c oryginalne kafelki
                document.querySelectorAll('article.o_kanban_record[data-pro-int="loading"]')
                    .forEach((r) => r.removeAttribute('data-pro-int'));
            })
            .finally(() => {
                need.forEach((n) => intInFlight.delete(n));
                scanInternalKanban();
            });
    }

    // ---- Mobilna lista surowc\u00f3w (wydania / wewn\u0119trzne) ----
    // Uproszczona lista na telefonie: klik w surowiec rozwija pod nim sekcj\u0119 edycji partii
    // (Skompletuj z, Data wa\u017cno\u015bci, Przechowuj w, Paczka docelowa, Ilo\u015b\u0107 + MAX) - bez okienek.
    // Dane i zapisy id\u0105 bezpo\u015brednio przez RPC (stock.move / stock.move.line).
    const ML_REFRESH_MIN_MS = 1000;
    const ML_RETRY_MS = 15000;
    let mlUid = 0;
    let ml = null;
    const mlCache = new Map(); // pickingId -> stan listy (powr\u00f3t do transferu jest natychmiastowy)

    function mlNew(pickingId) {
        return {
            uid: ++mlUid,
            pickingId,
            loading: false,
            loaded: false,
            loadedAt: 0,
            failedAt: 0,
            info: { state: '', code: '', origin: '' },
            moves: [],
            open: null,
            quants: new Map(), // productId -> { list, loading, failed }
            lotDates: new Map(), // id partii -> data wa\u017cno\u015bci (surowa), \u017ceby przy od\u015bwie\u017ceniu stan\u00f3w daty nie znika\u0142y
            destErr: '',
            locMap: new Map(), // nazwa lokalizacji -> id (podpowiedzi "Przechowuj w")
            nativeSig: '',
            err: '',
            rev: 0,
            queue: Promise.resolve(),
            destTimer: null,
            pkgTimer: null,
            q: '', // fraza z wyszukiwarki surowc\u00f3w
            msort: 'default', // sortowanie listy surowc\u00f3w: default | todo | done | az | loc
            sortOpen: false, // menu sortowania otwarte
            whereMore: new Set(), // id ruch\u00f3w z rozwini\u0119t\u0105 pe\u0142n\u0105 list\u0105 "Le\u017cy w magazynie"
            palPicker: null, // id linii z otwartym wyborem "Skompletuj z"
            destPicker: null, // id linii z otwartym wyborem "Przechowuj w"
            destMv: null,
            destRes: null,
            picker: null, // id ruchu, dla kt\u00f3rego otwarty jest wyb\u00f3r partii do dodania
            pkgMap: new Map(), // nazwa paczki -> id (podpowiedzi "Paczka docelowa")
            uoms: new Map(), // id jednostki -> nazwa
            uomTried: new Set(),
        };
    }

    // filtr: s\u0142owa rozdzielone spacj\u0105 musz\u0105 wyst\u0105pi\u0107 wszystkie; s\u0142owo z "-" lub "!" na pocz\u0105tku wyklucza (np. "naw -zapasy")
    function mlTerms(q) {
        const pos = [];
        const neg = [];
        String(q || '').toLowerCase().split(/\s+/).filter(Boolean).forEach((t) => {
            if ((t[0] === '-' || t[0] === '!') && t.length > 1) neg.push(t.slice(1));
            else if (t !== '-' && t !== '!') pos.push(t);
        });
        return { pos, neg };
    }

    function mlMatch(hay, q) {
        const { pos, neg } = mlTerms(q);
        const h = String(hay || '').toLowerCase();
        return pos.every((t) => h.includes(t)) && !neg.some((t) => h.includes(t));
    }

    function mlWithTimeout(promise, ms) {
        return new Promise((resolve, reject) => {
            const t = setTimeout(() => reject(new Error('przekroczono czas odpowiedzi')), ms);
            promise.then(
                (v) => { clearTimeout(t); resolve(v); },
                (e) => { clearTimeout(t); reject(e); }
            );
        });
    }

    const mlEsc = (s) =>
        String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[c]));

    function mlPlural(n) {
        if (n === 1) return 'partia';
        const d = n % 10;
        const t = n % 100;
        return d >= 2 && d <= 4 && !(t >= 12 && t <= 14) ? 'partie' : 'partii';
    }

    function mlParseName(full) {
        const m = String(full || '').match(/^\s*\[([^\]]*)\]\s*(.*)$/);
        return m ? { code: m[1], name: m[2] } : { code: '', name: String(full || '') };
    }

    const ML_LINE_FIELDS = [
        'move_id', 'location_id', 'location_dest_id', 'lot_id', 'lot_name',
        'expiration_date', 'removal_date', 'quantity', 'result_package_id', 'product_uom_id',
        'allowed_uom_ids',
    ];

    function mlMakeLine(l) {
        return {
            id: l.id,
            locId: l.location_id ? l.location_id[0] : false,
            loc: l.location_id ? l.location_id[1] : '',
            lotId: l.lot_id ? l.lot_id[0] : false,
            lot: l.lot_id ? l.lot_id[1] : l.lot_name || '',
            exp: formatServerDate(l.expiration_date),
            expRaw: l.expiration_date || '',
            removal: formatServerDate(l.removal_date),
            destId: l.location_dest_id ? l.location_dest_id[0] : false,
            dest: l.location_dest_id ? l.location_dest_id[1] : '',
            pkgId: l.result_package_id ? l.result_package_id[0] : false,
            pkg: l.result_package_id ? l.result_package_id[1] : '',
            uomId: l.product_uom_id ? l.product_uom_id[0] : false,
            uom: l.product_uom_id ? l.product_uom_id[1] : '',
            allowed: Array.isArray(l.allowed_uom_ids) ? l.allowed_uom_ids : [],
            qty: l.quantity || 0,
            saved: l.quantity || 0, // ostatnia warto\u015b\u0107 potwierdzona na serwerze
        };
    }

    function mlLoad(pickingId) {
        if (!ml || ml.pickingId !== pickingId) ml = mlNew(pickingId);
        const my = ml;
        if (my.loading) return;
        my.loading = true;
        Promise.all([
            rpcSearchRead('stock.picking', [['id', '=', pickingId]], ['state', 'picking_type_code', 'origin', 'location_id', 'location_dest_id']),
            rpcSearchRead(
                'stock.move',
                [['picking_id', '=', pickingId]],
                ['product_id', 'product_uom_qty', 'product_uom', 'picked', 'location_id', 'location_dest_id', 'use_expiration_date', 'state']
            ),
            rpcSearchRead('stock.move.line', [['picking_id', '=', pickingId]], ML_LINE_FIELDS, { order: 'id' }),
        ])
            .then(([pk, moves, lines]) => {
                const p = pk && pk[0];
                my.info = {
                    state: p ? p.state : '',
                    code: p ? p.picking_type_code : '',
                    origin: p && p.origin ? String(p.origin) : '',
                    srcLocId: p && p.location_id ? p.location_id[0] : false,
                    srcName: p && p.location_id ? String(p.location_id[1] || '') : '',
                    destName: p && p.location_dest_id ? String(p.location_dest_id[1] || '') : '',
                };
                const byMove = new Map();
                for (const l of lines) {
                    // daty wa\u017cno\u015bci znane z linii od razu trafiaj\u0105 do cache partii (data nie mruga po od\u015bwie\u017ceniu stan\u00f3w)
                    if (l.lot_id && l.expiration_date && !my.lotDates.has(l.lot_id[0])) my.lotDates.set(l.lot_id[0], l.expiration_date);
                    if (!l.move_id) continue;
                    if (!byMove.has(l.move_id[0])) byMove.set(l.move_id[0], []);
                    byMove.get(l.move_id[0]).push(mlMakeLine(l));
                }
                my.moves = moves
                    .filter((m) => m.product_id)
                    .map((m) => {
                        const nm = mlParseName(m.product_id[1]);
                        return {
                            id: m.id,
                            productId: m.product_id[0],
                            code: nm.code,
                            name: nm.name,
                            demand: m.product_uom_qty || 0,
                            unit: m.product_uom ? m.product_uom[1] : '',
                            unitId: m.product_uom ? m.product_uom[0] : false,
                            picked: !!m.picked,
                            state: m.state || '',
                            useExp: !!m.use_expiration_date,
                            srcId: m.location_id ? m.location_id[0] : false,
                            destId: m.location_dest_id ? m.location_dest_id[0] : false,
                            lines: byMove.get(m.id) || [],
                        };
                    });
                if (my.open !== null && !my.moves.some((m) => m.id === my.open)) my.open = null;
                my.loaded = true;
                my.loadedAt = Date.now();
                if (ml === my) mlDestPrefetch(my.moves);
                mlBump(my);
                if (ml === my) mlFixDraft(my);
                if (ml === my) mlDropAutoCustomer(my);
                // stany magazynowe pobieramy od razu dla wszystkich surowc\u00f3w, \u017ceby "Le\u017cy w magazynie" by\u0142o gotowe po rozwini\u0119ciu
                if (ml === my) {
                    const need = [...new Set(my.moves.map((m) => m.productId))].filter((id) => {
                        const q = my.quants.get(id);
                        return !(q && (q.list || q.loading));
                    });
                    if (need.length) mlFetchQuantsMany(need);
                }
            })
            .catch((e) => {
                my.failedAt = Date.now();
                console.warn('[Odoo Pro] lista mobilna: nie uda\u0142o si\u0119 pobra\u0107 danych', e);
            })
            .finally(() => {
                my.loading = false;
            });
    }

    // Dodanie surowca do zatwierdzonego transferu daje nowy ruch w statusie "wersja robocza", a przez to ca\u0142y transfer
    // wraca do "wersji roboczej". Potwierdzamy taki ruch (i rezerwujemy), \u017ceby transfer wr\u00f3ci\u0142 do poprzedniego statusu.
    const mlFixTried = new Set();
    function mlFixDraft(my) {
        if (my.info.state !== 'draft' || !my.moves.length) return;
        const drafts = my.moves.filter((m) => m.state === 'draft');
        if (!drafts.length || drafts.length === my.moves.length) return; // ca\u0142y transfer w wersji roboczej - to nie ten przypadek
        const key = my.pickingId + ':' + drafts.map((m) => m.id).join(',');
        if (mlFixTried.has(key)) return;
        mlFixTried.add(key);
        (async () => {
            try {
                await rpcCall('stock.picking', 'action_confirm', [[my.pickingId]]);
                try {
                    await rpcCall('stock.picking', 'action_assign', [[my.pickingId]]);
                } catch (e) {
                    console.warn('[Odoo Pro] lista mobilna: rezerwacja po potwierdzeniu nieudana', e);
                }
            } catch (e) {
                console.warn('[Odoo Pro] lista mobilna: nie uda\u0142o si\u0119 potwierdzi\u0107 nowej pozycji', e);
                return;
            }
            my.loadedAt = 0;
            my.nativeSig = '';
            my.loading = false;
            if (ml === my) mlLoad(my.pickingId);
            // natywny formularz pokazuje stary status - od\u015bwie\u017camy go, o ile u\u017cytkownik nie ma niezapisanych zmian
            setTimeout(() => {
                if (!mlSaveBtn() && ml === my) location.reload();
            }, 600);
        })();
    }

    // Partie oznaczone "(surowiec klienta)" Odoo rezerwuje samo (FEFO) - w wydaniach / wewn\u0119trznych nie mog\u0105 trafia\u0107 do linii
    // automatycznie. Usuwamy takie linie (zdejmujemy rezerwacj\u0119), chyba \u017ce dodano je r\u0119cznie (mlAdd -> localStorage) albo ruch jest skompletowany.
    const ML_CUST_KEEP_KEY = 'odooPro.custLotKeep';
    const mlCustTried = new Set();
    function mlCustKeepLoad() {
        try { return new Set(JSON.parse(localStorage.getItem(ML_CUST_KEEP_KEY)) || []); } catch (e) { return new Set(); }
    }
    function mlCustKeepAdd(id) {
        const s = mlCustKeepLoad();
        s.add(id);
        try { localStorage.setItem(ML_CUST_KEEP_KEY, JSON.stringify([...s].slice(-500))); } catch (e) { /* bez storage */ }
    }
    function mlDropAutoCustomer(my) {
        if (!my.info || !['outgoing', 'internal'].includes(my.info.code)) return;
        if (['done', 'cancel'].includes(my.info.state)) return;
        const keep = mlCustKeepLoad();
        const ids = [];
        my.moves.forEach((m) => {
            if (m.picked || m.state === 'done' || m.state === 'cancel') return;
            m.lines.forEach((l) => {
                if (isCustomerLot(l.lot) && !keep.has(l.id)) ids.push(l.id);
            });
        });
        if (!ids.length) return;
        const key = my.pickingId + ':' + ids.join(',');
        if (mlCustTried.has(key)) return;
        mlCustTried.add(key);
        mlQueue(async () => {
            try {
                await rpcCall('stock.move.line', 'unlink', [ids]);
            } catch (e) {
                console.warn('[Odoo Pro] nie uda\u0142o si\u0119 zdj\u0105\u0107 rezerwacji partii klienta', e);
                return;
            }
            my.loadedAt = 0;
            my.nativeSig = '';
            my.loading = false;
            if (ml === my) mlLoad(my.pickingId);
        });
    }

    // zmiana stanu + natychmiastowe przerysowanie (je\u015bli to aktualna lista)
    function mlBump(my) {
        my.rev++;
        if (ml === my) {
            scanMobileList();
            scanDesktopLines();
        }
    }

    // dok\u0142adne 16px marginesu z obu stron ekranu, niezale\u017cnie od padding\u00f3w rodzic\u00f3w w formularzu Odoo
    const ML_SIDE = 16;
    let mlFitQueued = false;
    function mlFit() {
        mlFitQueued = false;
        const box = document.querySelector('.o_pro_ml');
        if (!box || !box.isConnected) return;
        const vw = document.documentElement.clientWidth;
        if (!vw) return;
        const r = box.getBoundingClientRect();
        if (!r.width && !r.height) return; // ukryta zak\u0142adka - dopasujemy po pokazaniu
        const want = Math.max(0, vw - 2 * ML_SIDE);
        if (Math.abs(r.left - ML_SIDE) < 0.5 && Math.abs(r.width - want) < 0.5) return;
        const cur = parseFloat(box.style.marginLeft) || 0;
        const natural = r.left - cur; // pozycja bez naszego przesuni\u0119cia
        box.style.maxWidth = 'none';
        box.style.width = want + 'px';
        box.style.marginLeft = ML_SIDE - natural + 'px';
    }
    function mlQueueFit() {
        if (mlFitQueued) return;
        mlFitQueued = true;
        requestAnimationFrame(mlFit);
    }

    function mlReadOnly() {
        return !ml || ml.info.state === 'done' || ml.info.state === 'cancel';
    }

    function mlQueue(fn) {
        const my = ml;
        if (!my) return;
        my.queue = my.queue
            .then(() => fn())
            .catch((e) => {
                console.warn('[Odoo Pro] lista mobilna: operacja nieudana', e);
                my.err = 'Nie uda\u0142o si\u0119 zapisa\u0107: ' + (e && e.message ? e.message : e);
                mlBump(my);
            });
    }

    // ---- stany magazynowe (jak w oknie "Szczeg\u00f3\u0142owe operacje") ----
    // jedno zbiorcze pobranie stan\u00f3w dla wielu surowc\u00f3w naraz (zamiast 3 zapyta\u0144 na ka\u017cdy surowiec)
    function mlFetchQuantsMany(productIds) {
        const my = ml;
        const ids = [...new Set(productIds)];
        const qs = ids.map((id) => {
            let q = my.quants.get(id);
            if (!q) {
                q = { list: null, loading: false, failed: false };
                my.quants.set(id, q);
            }
            q.loading = true;
            return q;
        });
        const baseDom = [
            ['product_id', 'in', ids],
            ['location_id.usage', '=', 'internal'],
            ['quantity', '>', 0],
        ];
        return Promise.all([
            rpcSearchRead(
                'stock.quant',
                baseDom,
                ['product_id', 'location_id', 'lot_id', 'quantity', 'reserved_quantity', 'product_uom_id', 'package_id', 'owner_id']
            ),
            my.info.srcLocId
                ? rpcSearchRead('stock.quant', baseDom.concat([['location_id', 'child_of', my.info.srcLocId]]), ['id'])
                : Promise.resolve(null),
        ])
            .then(([list, inSrc]) => {
                const srcIds = inSrc ? new Set(inSrc.map((r) => r.id)) : null;
                const byProd = new Map(ids.map((id) => [id, []]));
                list.forEach((x) => {
                    if (x.product_id && byProd.has(x.product_id[0])) byProd.get(x.product_id[0]).push(x);
                });
                ids.forEach((id, k) => {
                    const q = qs[k];
                    q.failed = false;
                    const oldExp = new Map();
                    (q.all || []).forEach((o) => {
                        if (o.lotId && o.expRaw) oldExp.set(o.lotId, o.expRaw);
                    });
                    q.all = byProd
                        .get(id)
                        .map((x) => ({
                            id: x.id,
                            locId: x.location_id ? x.location_id[0] : false,
                            loc: x.location_id ? x.location_id[1] : '',
                            lotId: x.lot_id ? x.lot_id[0] : false,
                            lot: x.lot_id ? x.lot_id[1] : '',
                            exp: formatServerDate(x.lot_id ? my.lotDates.get(x.lot_id[0]) || oldExp.get(x.lot_id[0]) || '' : ''),
                            expRaw: x.lot_id ? my.lotDates.get(x.lot_id[0]) || oldExp.get(x.lot_id[0]) || '' : '',
                            quantity: x.quantity || 0,
                            reserved: x.reserved_quantity || 0,
                            unit: x.product_uom_id ? x.product_uom_id[1] : '',
                            pkgId: x.package_id ? x.package_id[0] : false,
                            pkg: x.package_id ? x.package_id[1] : '',
                            ownerId: x.owner_id ? x.owner_id[0] : false,
                            owner: x.owner_id ? x.owner_id[1] : '',
                            _id: x.id,
                        }))
                        .sort(
                            (a, b) =>
                                shortLocation(a.loc).localeCompare(shortLocation(b.loc), 'pl', { numeric: true }) ||
                                a.lot.localeCompare(b.lot, 'pl', { numeric: true })
                        );
                    // "Skompletuj z": tylko stany spod lokalizacji \u017ar\u00f3d\u0142owej transferu (jak w oknie szczeg\u00f3\u0142\u00f3w)
                    q.list = srcIds ? q.all.filter((x) => srcIds.has(x._id)) : q.all;
                    q.loading = false;
                });
                if (ml === my) mlBump(my); // lista "Le\u017cy w magazynie" gotowa - daty wa\u017cno\u015bci doci\u0105gamy ni\u017cej
                // daty wa\u017cno\u015bci partii (jak kolumna "Data wa\u017cno\u015bci" w oknie wyboru) - osobno, bo nie blokuj\u0105 listy
                const lotIds = [
                    ...new Set(list.filter((x) => x.lot_id && !my.lotDates.has(x.lot_id[0])).map((x) => x.lot_id[0])),
                ];
                if (!lotIds.length) return null;
                return rpcSearchRead('stock.lot', [['id', 'in', lotIds]], ['expiration_date'])
                    .then((lots) => {
                        lots.forEach((x) => my.lotDates.set(x.id, x.expiration_date || ''));
                        lotIds.forEach((id) => {
                            if (!my.lotDates.has(id)) my.lotDates.set(id, '');
                        });
                        const dates = my.lotDates;
                        qs.forEach((q) =>
                            (q.all || []).forEach((x) => {
                                const raw = x.lotId ? dates.get(x.lotId) || x.expRaw || '' : '';
                                x.expRaw = raw;
                                x.exp = formatServerDate(raw);
                            })
                        );
                        if (ml === my) mlBump(my);
                    })
                    .catch((e) => console.warn('[Odoo Pro] lista mobilna: nie uda\u0142o si\u0119 pobra\u0107 dat wa\u017cno\u015bci', e));
            })
            .catch((e) => {
                qs.forEach((q) => {
                    q.failed = true;
                    q.loading = false;
                });
                console.warn('[Odoo Pro] lista mobilna: nie uda\u0142o si\u0119 pobra\u0107 stan\u00f3w', e);
                if (ml === my) mlBump(my);
            });
    }

    function mlFetchQuants(productId) {
        return mlFetchQuantsMany([productId]);
    }

    function mlEnsureQuants(productId) {
        const q = ml.quants.get(productId);
        if (q && (q.list || q.loading || q.failed)) return q;
        mlFetchQuants(productId);
        return ml.quants.get(productId);
    }

    function mlQuantFor(m, line) {
        const q = ml.quants.get(m.productId);
        if (!q || !q.list) return null;
        return (
            (q.all || q.list).find((x) => x.locId === line.locId && (x.lotId || 0) === (line.lotId || 0)) || null
        );
    }

    // ---- render ----
    function mlSub(m) {
        const lots = [...new Set(m.lines.map((l) => l.lot).filter(Boolean))];
        const tail = lots.length ? lots.join(', ') : m.lines.length ? 'wybierz parti\u0119' : 'brak partii';
        return tail;
    }

    const mlSum = (m) => m.lines.reduce((a, l) => a + (l.qty || 0), 0);

    function mlColor(m) {
        const s = mlSum(m);
        if (!(s > 1e-9)) return '#dc3545';
        if (s < m.demand - 1e-9) return '#fd7e14';
        return '#198754';
    }

    function mlQtyHtml(m) {
        return `${formatQty(mlSum(m))} / ${formatQty(m.demand)}<small>${mlEsc(m.unit)}</small>`;
    }

    // kolejno\u015b\u0107 partii na listach wyboru: data wa\u017cno\u015bci rosn\u0105co (bez daty na ko\u0144cu), przy tej samej dacie miejsce rosn\u0105co
    // przeterminowane partie nie s\u0105 pokazywane w wyborze / dodawaniu pozycji
    function mlUsableQuants(list) {
        return list.filter((x) => !isExpiredRaw(x.expRaw));
    }
    const ML_EXPIRED_MSG = 'Brak wa\u017cnych stan\u00f3w magazynowych tego surowca (przeterminowane pomini\u0119to).';

    function mlSortedQuants(list) {
        return mlUsableQuants(list).sort((a, b) => {
            const ca = isCustomerLot(a.lot);
            const cb = isCustomerLot(b.lot);
            if (ca !== cb) return ca ? 1 : -1; // surowiec klienta zawsze na ko\u0144cu
            const x = a.expRaw || '9999';
            const y = b.expRaw || '9999';
            if (x !== y) return x < y ? -1 : 1;
            return (
                shortLocation(a.loc).localeCompare(shortLocation(b.loc), 'pl', { numeric: true }) ||
                a.lot.localeCompare(b.lot, 'pl', { numeric: true })
            );
        });
    }

    // podpowiadane miejsce "Przechowuj w": pierwsza (wg kolejno\u015bci z "Le\u017cy w magazynie" / panelu partii)
    // lokalizacja stanu tego surowca, kt\u00f3r\u0105 wolno wybra\u0107 jako docelow\u0105 (tylko WH/..., bez BAZ, NAW i kwarantanny)
    function mlSuggestDestQuant(m) {
        const qs = mlEnsureQuants(m.productId);
        const list = (qs && (qs.all || qs.list)) || [];
        const ok = list
            .filter((x) => x.locId && /^WH\//.test(x.loc || '') && !/kwarantann|\(k\)/i.test(x.loc || ''))
            .sort((a, b) => cmpStock({ loc: a.loc, exp: a.expRaw, lot: a.lot }, { loc: b.loc, exp: b.expRaw, lot: b.lot }, shortLocation));
        return ok[0] || null;
    }
    // przycisk w stylu MAX obok pola "Przechowuj w" (ustawia podpowiadane miejsce jednym klikni\u0119ciem)
    function mlSuggestBtnHtml(m, l, ids) {
        const q = mlSuggestDestQuant(m);
        if (!q || q.locId === l.destId) return '';
        return `<button type="button" class="o_pro_ml_btn" data-act="destsuggest" ${ids} title="Ustaw miejsce: ${mlEsc(q.loc)}">${mlEsc(mlSrcLoc(q.loc))}</button>`;
    }

    // miejsce \u017ar\u00f3d\u0142owe: z nawa\u017calni skracamy do NAW/<ostatni cz\u0142on>, reszta jak shortLocation
    function mlSrcLoc(name) {
        name = name || '';
        if (isNaw(name)) {
            const p = name.split('/');
            return p.length > 1 ? 'NAW/' + p[p.length - 1] : name;
        }
        return shortLocation(name);
    }
    // "Le\u017cy w magazynie": rodzaj miejsca (kolor) i skr\u00f3cona nazwa; w nawa\u017calni miejscem jest sama data
    function mlWhereKind(name, lot) {
        const r = stockLocRank(name);
        if (r === 4) return 'qt'; // kwarantanna zawsze na czerwono
        if (isCustomerLot(lot)) return 'cust'; // surowiec klienta na fioletowo
        return r === 0 ? 'wh' : r === 1 ? 'naw' : r === 2 ? 'baz' : r === 4 ? 'qt' : 'ot';
    }
    function mlWhereLoc(name) {
        name = name || '';
        if (stockLocRank(name) === 1) {
            const m = name.match(/\d{2}\.\d{2}\.\d{4}/);
            if (m) return m[0];
            const p = name.split('/');
            return p[p.length - 1];
        }
        return mlSrcLoc(name);
    }
    // transfer ko\u0144czy si\u0119 w magazynie WH
    function mlToWh() {
        return !!(ml && ml.info && /^WH\//.test(ml.info.destName || ''));
    }
    // "Przechowuj w" nie ustawione: nadal domy\u015blne miejsce docelowe transferu (np. samo WH/Zapasy)
    function mlDestIsDefault(l) {
        return !!(ml && ml.info && ml.info.destName && l.dest === ml.info.destName);
    }
    // miejsce docelowe: przy transferze na WH lokacje WH/... pokazujemy samym ostatnim cz\u0142onem (np. S-1-1-1)
    function mlDestLabel(name) {
        name = name || '';
        return mlToWh() && /^WH\//.test(name) ? name.split('/').pop() : name;
    }

    // wiersz partii (ten sam wygl\u0105d w li\u015bcie "Dodaj pozycj\u0119" i przy "Skompletuj z")
    function mlQuantRowHtml(x, attrs, cls, noPkg) {
        const free = Math.max(0, x.quantity - x.reserved);
        const sub = [
            x.exp ? `Wa\u017cno\u015b\u0107: ${x.exp}` : '',
            x.pkg && !noPkg ? `Opakowanie: ${x.pkg}` : '',
            x.owner ? `W\u0142a\u015bciciel: ${x.owner}` : '',
        ]
            .filter(Boolean)
            .join(' \u00b7 ');
        const hay = `${x.loc} ${x.lot} ${x.exp} ${x.pkg} ${x.owner}`.toLowerCase();
        return (
            `<button type="button" class="o_pro_ml_pk_row${cls || ''}" ${attrs} data-q="${mlEsc(hay)}">` +
            `<span class="l"><b>${mlEsc(mlSrcLoc(x.loc))}${x.lot ? ' - ' + mlEsc(x.lot) : ''}</b>` +
            `${sub ? `<small>${mlEsc(sub)}</small>` : ''}</span>` +
            `<span class="r">${formatQty(x.quantity)} ${mlEsc(x.unit)}<small>wolne: ${formatQty(free)}</small></span>` +
            `</button>`
        );
    }

    // desktop: wsp\u00f3lna zawarto\u015b\u0107 okna modalnego z list\u0105 partii (wyszukiwarka + tabela stan\u00f3w); klikni\u0119cie wiersza od razu wybiera
    function mlModalListHtml(m, list, cur, msg, rowAttrs) {
        if (!list.length) return `<div class="o_pro_ml_pk_empty o_pro_dl_me">${msg}</div>`;
        if (!mlUsableQuants(list).length) return `<div class="o_pro_ml_pk_empty o_pro_dl_me">${ML_EXPIRED_MSG}</div>`;
        let h =
            `<div class="o_pro_dl_ms"><i class="fa fa-search" aria-hidden="true"></i>` +
            `<input class="o_pro_ml_in" type="search" autocomplete="off" enterkeyhint="search"` +
            ` placeholder="Szukaj: miejsce, partia\u2026 (-s\u0142owo wyklucza)" data-act="pkfilter" data-mv="${m.id}"></div>` +
            `<div class="o_pro_dl_mt"><span>Miejsce</span><span>Partia</span><span>Wa\u017cno\u015b\u0107</span><span>Stan</span><span>Wolne</span></div>` +
            `<div class="o_pro_ml_pk_list o_pro_dl_ml">`;
        mlSortedQuants(list).forEach((x) => {
            const free = Math.max(0, x.quantity - x.reserved);
            const sub = x.owner ? `W\u0142a\u015bciciel: ${x.owner}` : '';
            const hay = `${x.loc} ${x.lot} ${x.exp} ${x.pkg} ${x.owner}`.toLowerCase();
            h +=
                `<button type="button" class="o_pro_ml_pk_row o_pro_dl_mr${x === cur ? ' on' : ''}" ${rowAttrs(x)} data-q="${mlEsc(hay)}">` +
                `<span class="c1">${mlEsc(mlSrcLoc(x.loc))}${sub ? `<small>${mlEsc(sub)}</small>` : ''}</span>` +
                `<span class="c2">${x.lot ? `<b>${mlEsc(x.lot)}</b>` : '\u2014'}</span>` +
                `<span class="c3">${x.exp ? mlEsc(x.exp) : '\u2014'}</span>` +
                `<span class="c4">${formatQty(x.quantity)} ${mlEsc(x.unit)}</span>` +
                `<span class="c5">${formatQty(free)}</span></button>`;
        });
        return h + '</div>';
    }

    // desktop: wyb\u00f3r partii "Skompletuj z" w oknie modalnym (wygl\u0105d jak dialog Odoo)
    function mlPalModalHtml(m, l, qs) {
        const list = (qs && qs.list) || [];
        const ids = `data-mv="${m.id}" data-ln="${l.id}"`;
        return (
            `<div class="o_pro_ml_pk o_pro_dl_mdl" role="dialog" aria-modal="true" aria-label="Skompletuj z">` +
            `<div class="o_pro_dl_mh"><b>Skompletuj z</b>` +
            `<button type="button" class="o_pro_dl_mx" aria-label="Zamknij" data-act="palclose" ${ids}><i class="fa fa-times" aria-hidden="true"></i></button></div>` +
            mlModalListHtml(m, list, mlQuantFor(m, l), qs && qs.loading ? '\u0141adowanie stan\u00f3w\u2026' : 'Brak stan\u00f3w magazynowych tego surowca.',
                (x) => `data-act="palpick" ${ids} data-qi="${list.indexOf(x)}"`) +
            `</div>`
        );
    }

    // desktop: "Dodaj pozycj\u0119" w oknie modalnym (taki sam wygl\u0105d jak "Skompletuj z")
    function mlAddModalHtml(m, qs) {
        let msg = '';
        if (!qs || (qs.loading && !qs.list)) msg = '\u0141adowanie stan\u00f3w\u2026';
        else if (qs.failed || !qs.list) msg = 'Nie uda\u0142o si\u0119 pobra\u0107 stan\u00f3w magazynowych.';
        else if (!qs.list.length) msg = 'Brak stan\u00f3w magazynowych tego surowca.';
        const list = (qs && qs.list) || [];
        return (
            `<div class="o_pro_ml_pk o_pro_dl_mdl" role="dialog" aria-modal="true" aria-label="Dodaj pozycj\u0119">` +
            `<div class="o_pro_dl_mh"><b>Dodaj pozycj\u0119</b>` +
            `<button type="button" class="o_pro_dl_mx" aria-label="Zamknij" data-act="pkclose" data-mv="${m.id}"><i class="fa fa-times" aria-hidden="true"></i></button></div>` +
            mlModalListHtml(m, list, null, msg, (x) => `data-act="pkpick" data-mv="${m.id}" data-qi="${list.indexOf(x)}"`) +
            `<div class="o_pro_dl_mf"><button type="button" class="o_pro_dl_mc" data-act="addempty" data-mv="${m.id}">+ Nowa pusta pozycja</button></div></div>`
        );
    }

    // panel wyboru partii dla istniej\u0105cej linii (zamiast listy rozwijanej)
    function mlPalPanelHtml(m, l, qs) {
        const list = (qs && qs.list) || [];
        let h =
            `<div class="o_pro_ml_pk" style="margin-top:6px"><div class="o_pro_ml_pk_hd"><b>Skompletuj z</b>` +
            `<button type="button" class="o_pro_ml_btn o_pro_ml_x" aria-label="Zamknij" data-act="palclose" data-mv="${m.id}" data-ln="${l.id}"><i class="fa fa-times" aria-hidden="true"></i></button></div>`;
        if (!list.length || !mlUsableQuants(list).length) {
            h += `<div class="o_pro_ml_pk_empty">${qs && qs.loading ? '\u0141adowanie stan\u00f3w\u2026' : list.length ? ML_EXPIRED_MSG : 'Brak stan\u00f3w magazynowych tego surowca.'}</div>`;
        } else {
            h +=
                `<input class="o_pro_ml_in" type="search" autocomplete="off" enterkeyhint="search"` +
                ` placeholder="Szukaj: miejsce, partia\u2026 (-s\u0142owo wyklucza)" data-act="pkfilter" data-mv="${m.id}">` +
                `<div class="o_pro_ml_pk_list">`;
            const cur = mlQuantFor(m, l);
            mlSortedQuants(list).forEach((x) => {
                h += mlQuantRowHtml(x, `data-act="palpick" data-mv="${m.id}" data-ln="${l.id}" data-qi="${list.indexOf(x)}"`, x === cur ? ' on' : '');
            });
            h += '</div>';
        }
        return h + '</div>';
    }

    function mlEnsureUoms(ids) {
        const my = ml;
        const need = ids.filter((id) => !my.uoms.has(id) && !my.uomTried.has(id));
        if (!need.length) return;
        need.forEach((id) => my.uomTried.add(id));
        rpcSearchRead('uom.uom', [['id', 'in', need]], ['display_name'])
            .then((rows) => rows.forEach((r) => my.uoms.set(r.id, r.display_name)))
            .catch((e) => console.warn('[Odoo Pro] lista mobilna: nie uda\u0142o si\u0119 pobra\u0107 jednostek', e))
            .finally(() => {
                if (ml === my) mlBump(my);
            });
    }

    function mlDestRowsHtml(rows, mvId, lnId) {
        if (!rows) return '<div class="o_pro_ml_pk_empty">\u0141adowanie\u2026</div>';
        if (!rows.length) {
            return ml.destErr
                ? `<div class="o_pro_ml_pk_empty">Nie uda\u0142o si\u0119 pobra\u0107 miejsc: ${mlEsc(ml.destErr)}</div>` +
                      `<button type="button" class="o_pro_ml_add" data-act="destretry" data-mv="${mvId}" data-ln="${lnId}">Spr\u00f3buj ponownie</button>`
                : '<div class="o_pro_ml_pk_empty">Brak wynik\u00f3w</div>';
        }
        return rows
            .map(
                (r) =>
                    `<button type="button" class="o_pro_ml_pk_row o_pro_dl_dr" data-act="destpick" data-mv="${mvId}" data-ln="${lnId}"` +
                    ` data-lid="${r[0]}" data-nm="${mlEsc(r[1])}"><span class="l"><b>${mlEsc(mlDestLabel(r[1]))}</b></span></button>`
            )
            .join('');
    }

    function mlDestPanelHtml(m, l) {
        return (
            `<div class="o_pro_ml_pk" style="margin-top:6px"><div class="o_pro_ml_pk_hd"><b>Przechowuj w</b>` +
            `<button type="button" class="o_pro_ml_btn o_pro_ml_x" aria-label="Zamknij" data-act="destclose" data-mv="${m.id}" data-ln="${l.id}"><i class="fa fa-times" aria-hidden="true"></i></button></div>` +
            `<input class="o_pro_ml_in" type="search" autocomplete="off" enterkeyhint="search" placeholder="Szukaj miejsca\u2026 (-s\u0142owo wyklucza)"` +
            ` data-act="destfilter" data-mv="${m.id}" data-ln="${l.id}">` +
            `<div class="o_pro_ml_pk_list o_pro_ml_dl_list">${mlDestRowsHtml(ml.destRes, m.id, l.id)}</div></div>`
        );
    }

    // desktop: wyb\u00f3r miejsca "Przechowuj w" w oknie modalnym (taki sam wygl\u0105d jak "Skompletuj z")
    function mlDestModalHtml(m, l) {
        const ids = `data-mv="${m.id}" data-ln="${l.id}"`;
        return (
            `<div class="o_pro_ml_pk o_pro_dl_mdl" role="dialog" aria-modal="true" aria-label="Przechowuj w">` +
            `<div class="o_pro_dl_mh"><b>Przechowuj w</b>` +
            `<button type="button" class="o_pro_dl_mx" aria-label="Zamknij" data-act="destclose" ${ids}><i class="fa fa-times" aria-hidden="true"></i></button></div>` +
            `<div class="o_pro_dl_ms"><i class="fa fa-search" aria-hidden="true"></i>` +
            `<input class="o_pro_ml_in" type="search" autocomplete="off" enterkeyhint="search" placeholder="Szukaj miejsca\u2026 (-s\u0142owo wyklucza)" data-act="destfilter" ${ids}></div>` +
            `<div class="o_pro_ml_pk_list o_pro_ml_dl_list o_pro_dl_ml">${mlDestRowsHtml(ml.destRes, m.id, l.id)}</div></div>`
        );
    }

    // zapami\u0119tane wyniki wyszukiwania miejsc (zapytanie -> lista), \u017ceby okno "Przechowuj w" otwiera\u0142o si\u0119 od razu z list\u0105
    const mlDestCache = new Map();
    function mlDestBase(l) {
        const parts = String(l.dest || '').split('/');
        return parts.length > 1 ? parts.slice(0, -1).join('/') : parts[0];
    }
    function mlDestPrefetch(moves) {
        const bases = new Set();
        moves.forEach((m) => m.lines.forEach((l) => { if (!isNaw(l.dest)) bases.add(mlDestBase(l)); }));
        bases.forEach((b) => {
            if (mlDestCache.has(mlDestKey(b))) return;
            mlSearchLoc(b, 30).then((rows) => mlDestCache.set(mlDestKey(b), rows)).catch(() => {});
        });
    }

    // wyszukiwanie miejsc "Przechowuj w": numer zapytania chroni przed nak\u0142adaniem si\u0119 odpowiedzi,
    // limit czasu i przycisk ponowienia - lista nigdy nie zostaje na "\u0141adowanie\u2026"
    function mlDestSearch(name, immediate) {
        const my = ml;
        clearTimeout(my.destTimer);
        const seq = (my.destSeq = (my.destSeq || 0) + 1);
        const paint = () => {
            if (ml !== my || my.destSeq !== seq) return;
            const el = document.querySelector('.o_pro_ml_dl_list');
            if (el) el.innerHTML = mlDestRowsHtml(my.destRes, my.destMv, my.destPicker);
            else if (my.destPicker != null) mlBump(my);
        };
        const run = async () => {
            try {
                const rows = await mlSearchLoc(name, 30);
                if (my.destSeq !== seq) return;
                my.destErr = '';
                my.destRes = rows;
                mlDestCache.set(mlDestKey(name), rows);
            } catch (e) {
                if (my.destSeq !== seq) return;
                console.warn('[Odoo Pro] lista mobilna: wyszukiwanie miejsc nieudane', e);
                my.destErr = (e && e.message) || 'b\u0142\u0105d';
                my.destRes = [];
            }
            paint();
        };
        if (immediate) run();
        else my.destTimer = setTimeout(run, 250);
    }

    function mlLineHtml(m, l, qs, ro) {
        const q = mlQuantFor(m, l);
        const unit = l.uom || m.unit;
        const ids = `data-mv="${m.id}" data-ln="${l.id}"`;
        const curLabel = l.lot
            ? `${mlSrcLoc(l.loc)} - ${l.lot}`
            : `${mlSrcLoc(l.loc)} \u2014 wybierz parti\u0119`;

        // Skompletuj z (wiersz w tym samym stylu co lista "Dodaj pozycj\u0119")
        let pick;
        const curRow = q
            ? mlQuantRowHtml(q.exp || !l.exp ? q : Object.assign({}, q, { exp: l.exp }), `data-act="${ro ? 'none' : 'palopen'}" ${ids}`, ' o_pro_ml_cur')
            : `<button type="button" class="o_pro_ml_pk_row o_pro_ml_cur" data-act="${ro ? 'none' : 'palopen'}" ${ids}>` +
              `<span class="l"><b>${mlEsc(curLabel)}</b>${l.exp ? `<small>Wa\u017cno\u015b\u0107: ${mlEsc(l.exp)}</small>` : ''}</span></button>`;
        if (ro) {
            pick = curRow.replace('<button', '<div').replace('</button>', '</div>').replace(/ type="button"/, '');
        } else {
            pick = curRow;
            if (ml.palPicker === l.id) pick += mlPalPanelHtml(m, l, qs);
        }

        // Przechowuj w
        let dest = '';
        if (isNaw(l.dest)) {
            dest = ''; // wydanie na NAW - miejsce docelowe jest narzucone, nie pokazujemy go
        } else if (ro) {
            dest = `<div class="o_pro_ml_v">${mlEsc(mlDestLabel(l.dest)) || '\u2014'}</div>`;
        } else {
            dest =
                `<div class="o_pro_ml_row">` +
                ddComboHtml(l, ids, mlDestIsDefault(l) || !l.dest) +
                mlSuggestBtnHtml(m, l, ids) +
                `</div>`;
            if (ml.destPicker === l.id) dest += mlDestPanelHtml(m, l);
        }
        if (dest) dest = `<div class="o_pro_ml_f full"><label>Przechowuj w</label>${dest}</div>`;

        // Ilo\u015b\u0107 + MAX
        const unitOk = q && (!unit || !q.unit || unit === q.unit);
        const qty = ro
            ? `<div class="o_pro_ml_v">${formatQty(l.qty)}</div>`
            : `<div class="o_pro_ml_row">` +
              `<input class="o_pro_ml_in" type="text" inputmode="decimal" autocomplete="off"` +
              ` value="${formatQtyInput(l.qty)}" data-act="qty" ${ids}>` +
              (unitOk ? `<button type="button" class="o_pro_ml_btn" data-act="max" ${ids}>MAX</button>` : '') +
              `</div>`;

        let foot = '<span></span>';
        if (!ro) {
            foot += `<a href="#" class="o_pro_ml_del" data-act="del" ${ids}>Usu\u0144</a>`;
        }

        return (
            `<div class="o_pro_ml_ln">` +
            `<div class="o_pro_ml_f"><label>Skompletuj z</label>${pick}</div>` +
            dest +
            `<div class="o_pro_ml_f full"><label>Ilo\u015b\u0107 (${mlEsc(unit)})</label>${qty}</div>` +
            `<div class="o_pro_ml_mut">${foot}</div></div>`
        );
    }

    // wyb\u00f3r partii do dodania (odpowiednik okna "Dodaj pozycj\u0119" z list\u0105 stan\u00f3w)
    function mlPickerHtml(m, qs) {
        let h =
            `<div class="o_pro_ml_pk"><div class="o_pro_ml_pk_hd"><b>Dodaj pozycj\u0119</b>` +
            `<button type="button" class="o_pro_ml_btn o_pro_ml_x" aria-label="Zamknij" data-act="pkclose" data-mv="${m.id}"><i class="fa fa-times" aria-hidden="true"></i></button></div>`;
        if (!qs || (qs.loading && !qs.list)) {
            h += '<div class="o_pro_ml_pk_empty">\u0141adowanie stan\u00f3w\u2026</div>';
        } else if (qs.failed || !qs.list) {
            h += '<div class="o_pro_ml_pk_empty">Nie uda\u0142o si\u0119 pobra\u0107 stan\u00f3w magazynowych.</div>';
        } else if (!qs.list.length) {
            h += '<div class="o_pro_ml_pk_empty">Brak stan\u00f3w magazynowych tego surowca.</div>';
        } else if (!mlUsableQuants(qs.list).length) {
            h += `<div class="o_pro_ml_pk_empty">${ML_EXPIRED_MSG}</div>`;
        } else {
            h +=
                `<input class="o_pro_ml_in" type="search" autocomplete="off" enterkeyhint="search"` +
                ` placeholder="Szukaj: miejsce, partia\u2026 (-s\u0142owo wyklucza)" data-act="pkfilter" data-mv="${m.id}">`;
            h += '<div class="o_pro_ml_pk_list">';
            mlSortedQuants(qs.list).forEach((x) => {
                h += mlQuantRowHtml(x, `data-act="pkpick" data-mv="${m.id}" data-qi="${qs.list.indexOf(x)}"`, '');
            });
            h += '</div>';
        }
        h += `<button type="button" class="o_pro_ml_add" data-act="addempty" data-mv="${m.id}">+ Nowa pusta pozycja</button>`;
        return h + '</div>';
    }

    const ML_WHERE_LIMIT = 3; // tyle pozycji "Le\u017cy w magazynie" wida\u0107 zawsze, reszta pod przyciskiem

    function mlBodyHtml(m) {
        const ro = mlReadOnly();
        const qs = mlEnsureQuants(m.productId);
        let h = '<div class="o_pro_ml_bd">';
        m.lines.forEach((l) => {
            h += mlLineHtml(m, l, qs, ro);
        });
        if (!m.lines.length) {
            h += '<div class="o_pro_ml_mut" style="margin:0 0 8px">Brak pozycji.</div>';
        }
        const picking = !ro && ml.info.state !== 'draft' && ml.picker === m.id;
        if (picking) h += mlPickerHtml(m, qs);
        // wed\u0142ug przydatno\u015bci (WH), potem nawa\u017calnia od najstarszej, na ko\u0144cu bazowe (kolejno\u015b\u0107 w cmpStock)
        const others = ((qs && (qs.all || qs.list)) || [])
            .slice()
            .sort((a, b) => cmpStock({ loc: a.loc, exp: a.expRaw, lot: a.lot }, { loc: b.loc, exp: b.expRaw, lot: b.lot }, shortLocation));
        if (!others.length && qs && qs.loading && !qs.all) {
            h += '<div class="o_pro_ml_where"><div class="o_pro_ml_where_hd">Le\u017cy w magazynie\u2026</div></div>';
        } else if (others.length) {
            const more = ml.whereMore.has(m.id);
            const lim = more ? others.length : ML_WHERE_LIMIT;
            h += `<div class="o_pro_ml_where"><div class="o_pro_ml_where_hd">Le\u017cy w magazynie (${others.length})</div>`;
            h += '<div class="o_pro_ml_where_tbl">';
            h += '<span class="th">Miejsce</span><span class="th">Partia</span><span class="th r">Wa\u017cno\u015b\u0107</span><span class="th r">Ilo\u015b\u0107</span>';
            others.slice(0, lim).forEach((x) => {
                const k = mlWhereKind(x.loc, x.lot);
                const expCls = isExpiredRaw(x.expRaw) ? ' o_pro_ml_where_exp' : '';
                const exp = x.exp ? `<span class="c nw${expCls}">${mlEsc(x.exp)}</span>` : '<span class="c nw">\u2014</span>';
                h +=
                    `<span class="c pl ${k}">${mlEsc(mlWhereLoc(x.loc))}</span>` +
                    `<span class="c lot" title="${mlEsc(x.lot)}">${mlEsc(x.lot) || '\u2014'}</span>${exp}` +
                    `<span class="c r nw">${formatQty(x.quantity)} ${mlEsc(x.unit)}</span>`;
            });
            h += '</div>';
            if (others.length > ML_WHERE_LIMIT) {
                h +=
                    `<button type="button" class="o_pro_ml_where_more" data-act="wheremore" data-mv="${m.id}">` +
                    (more ? 'Poka\u017c mniej' : `Poka\u017c wi\u0119cej (${others.length - ML_WHERE_LIMIT})`) +
                    '</button>';
            }
            h += '</div>';
        }
        if (!ro) {
            h += '<div class="o_pro_ml_acts">';
            if (ml.info.state !== 'draft' && !picking) {
                h += `<button type="button" class="o_pro_ml_add" data-act="add" data-mv="${m.id}">+ Dodaj pozycj\u0119</button>`;
            } else h += '<span></span>';
            h += `<button type="button" class="o_pro_ml_delmv" data-act="delmove" data-mv="${m.id}" aria-label="Usu\u0144 surowiec" title="Usu\u0144 surowiec"><i class="fa fa-trash-o" aria-hidden="true"></i></button></div>`;
        }
        return h + '</div>';
    }

    const ML_SORTS = [
        ['default', 'Domy\u015blnie'],
        ['todo', 'Niezrobione najpierw'],
        ['done', 'Zrobione najpierw'],
        ['az', 'Nazwa A\u2013Z'],
        ['za', 'Nazwa Z\u2013A'],
        ['loc', 'Lokalizacja rosn\u0105co'],
        ['locdesc', 'Lokalizacja malej\u0105co'],
    ];

    // lokalizacja, z kt\u00f3rej fizycznie bierzemy surowiec (dla linii z NAW - miejsce docelowe)
    function mlMoveLoc(m) {
        const locs = m.lines
            .map((l) => shortLocation(isNaw(l.loc) && l.dest ? l.dest : l.loc))
            .filter(Boolean)
            .sort((a, b) => a.localeCompare(b, 'pl', { numeric: true }));
        return locs[0] || '';
    }

    function mlMoveHay(m) {
        const lots = m.lines.map((l) => l.lot).filter(Boolean).join(' ');
        const locs = m.lines.map((l) => `${l.loc} ${l.dest}`).join(' ');
        return `${m.name} ${m.code || ''} ${lots} ${locs}`.toLowerCase();
    }

    // wszystkie surowce w wybranej kolejno\u015bci (filtr wyszukiwarki tylko chowa pozycje - nie usuwa ich z DOM,
    // inaczej po rozwini\u0119ciu/zwini\u0119ciu pozycji nie da\u0142oby si\u0119 zmieni\u0107 frazy i pokaza\u0107 reszty)
    function mlVisibleMoves() {
        const arr = ml.moves.map((m, i) => ({ m, i }));
        const by = ml.msort;
        const cmpName = (a, b) => a.m.name.localeCompare(b.m.name, 'pl', { numeric: true });
        if (by === 'todo') arr.sort((a, b) => (a.m.picked ? 1 : 0) - (b.m.picked ? 1 : 0) || a.i - b.i);
        else if (by === 'done') arr.sort((a, b) => (b.m.picked ? 1 : 0) - (a.m.picked ? 1 : 0) || a.i - b.i);
        else if (by === 'az') arr.sort((a, b) => cmpName(a, b) || a.i - b.i);
        else if (by === 'za') arr.sort((a, b) => cmpName(b, a) || a.i - b.i);
        else if (by === 'loc' || by === 'locdesc') {
            const dir = by === 'loc' ? 1 : -1;
            arr.sort((a, b) => {
                const x = mlMoveLoc(a.m);
                const y = mlMoveLoc(b.m);
                if (!x !== !y) return x ? -1 : 1; // bez lokalizacji na ko\u0144cu
                return dir * x.localeCompare(y, 'pl', { numeric: true }) || a.i - b.i;
            });
        }
        return arr.map((x) => x.m);
    }

    function mlToolsHtml() {
        const menu = ML_SORTS.map(
            ([k, label]) =>
                `<button type="button" class="o_pro_ml_menu_row${ml.msort === k ? ' on' : ''}" data-act="msort" data-sort="${k}">${label}</button>`
        ).join('');
        return (
            `<div class="o_pro_ml_tools">` +
            `<input class="o_pro_ml_in" type="search" autocomplete="off" enterkeyhint="search" placeholder="Szukaj..."` +
            ` data-act="mlsearch" value="${mlEsc(ml.q)}">` +
            `<button type="button" class="o_pro_ml_btn o_pro_ml_sortbtn${ml.msort !== 'default' ? ' on' : ''}" data-act="sortmenu" aria-label="Sortuj">` +
            `<i class="fa fa-sort" aria-hidden="true"></i></button>` +
            (ml.sortOpen ? `<div class="o_pro_ml_menu">${menu}</div>` : '') +
            `</div>`
        );
    }

    function mlItemHtml(m) {
        const open = ml.open === m.id;
        const ro = mlReadOnly();
        const sub = mlSub(m);
        const hid = mlMatch(mlMoveHay(m), ml.q) ? '' : ' hidden';
        return (
            `<div class="o_pro_ml_item${open ? ' open' : ''}" data-mv="${m.id}" data-q="${mlEsc(mlMoveHay(m))}"${hid}>` +
            `<div class="o_pro_ml_hd" role="button" tabindex="0" data-act="toggle" data-mv="${m.id}">` +
            `<span class="o_pro_ml_dot" style="background:${mlColor(m)}"></span>` +
            `<div class="o_pro_ml_nm"><b>${mlEsc(m.name)}</b><small>${mlEsc(sub)}</small></div>` +
            `<div class="o_pro_ml_q">${mlQtyHtml(m)}</div>` +
            `<label class="o_pro_ml_chk"><input type="checkbox" class="form-check-input" data-act="pick"` +
            ` data-mv="${m.id}"${m.picked ? ' checked' : ''}${ro ? ' disabled' : ''} aria-label="Skompletowano"></label>` +
            `<i class="fa fa-chevron-${open ? 'up' : 'down'}" aria-hidden="true"></i></div>` +
            (open ? mlBodyHtml(m) : '') +
            `</div>`
        );
    }

    // pozycje dodane w natywnym widoku, ale jeszcze niezapisane (nie ma ich w bazie, wi\u0119c nie ma ich w ml.moves)
    // liczba natywnych pozycji, kt\u00f3rych jeszcze nie ma w bazie (nowo dodany surowiec)
    function mlPendingCount() {
        const host = document.querySelector('div[name="move_ids"].o_field_stock_move_one2many');
        if (!host) return 0;
        const arts = [...host.querySelectorAll('article.o_kanban_record')].filter((a) => a.querySelector('.fw-bold'));
        return Math.max(0, arts.length - ml.moves.length);
    }

    function mlPendingHtml() {
        const host = document.querySelector('div[name="move_ids"].o_field_stock_move_one2many');
        if (!host) return '';
        const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
        const known = new Map();
        ml.moves.forEach((m) => {
            const k = norm(m.code ? `[${m.code}] ${m.name}` : m.name);
            known.set(k, (known.get(k) || 0) + 1);
        });
        let h = '';
        host.querySelectorAll('article.o_kanban_record').forEach((a) => {
            const nm = a.querySelector('.fw-bold');
            if (!nm) return;
            const k = norm(nm.textContent);
            if (known.get(k) > 0) {
                known.set(k, known.get(k) - 1);
                return;
            }
            const q = a.querySelector(':scope > span:not(.fw-bold)');
            const p = mlParseName(nm.textContent.trim());
            h +=
                `<div class="o_pro_ml_item o_pro_ml_pend"><div class="o_pro_ml_hd">` +
                `<span class="o_pro_ml_dot" style="background:#adb5bd"></span>` +
                `<div class="o_pro_ml_nm"><b>${mlEsc(p.name)}</b><small>niezapisane - zapisz dokument</small></div>` +
                `<div class="o_pro_ml_q">${q ? mlEsc(q.textContent.replace(/^\s*Ilo\u015b\u0107\s*/i, '').trim()) : ''}</div></div></div>`;
        });
        return h;
    }

    function mlHtml() {
        const picked = ml.moves.filter((m) => m.picked).length;
        let h = mlToolsHtml();
        h += `<div class="o_pro_ml_bar"><span>${picked} z ${ml.moves.length} skompletowane</span></div>`;
        if (ml.err) h += `<div class="o_pro_ml_err">${mlEsc(ml.err)}</div>`;
        const vis = mlVisibleMoves();
        vis.forEach((m) => {
            h += mlItemHtml(m);
        });
        h += mlPendingHtml();
        const shown = vis.filter((m) => mlMatch(mlMoveHay(m), ml.q)).length;
        h += `<div class="o_pro_ml_pk_empty o_pro_ml_nores"${shown ? ' hidden' : ''}>Brak wynik\u00f3w</div>`;
        const units = new Set(ml.moves.map((m) => m.unit));
        if (units.size === 1) {
            const sum = ml.moves.reduce((a, m) => a + mlSum(m), 0);
            const dem = ml.moves.reduce((a, m) => a + m.demand, 0);
            h += `<div class="o_pro_ml_tot"><span>Razem</span><span>${formatQty(sum)} / ${formatQty(dem)} ${mlEsc([...units][0])}</span></div>`;
        }
        return h;
    }

    // Szybka aktualizacja nag\u0142\u00f3wka (bez przerysowania listy, \u017ceby nie zamkn\u0105\u0107 klawiatury)
    function mlUpdateHeader(m) {
        dlUpdate(m); // widok desktopowy (wiersz tabeli + suma pod pozycjami)
        const box = document.querySelector('.o_pro_ml');
        if (!box || !ml) return;
        const it = box.querySelector(`.o_pro_ml_item[data-mv="${m.id}"]`);
        if (it) {
            const q = it.querySelector('.o_pro_ml_q');
            if (q) q.innerHTML = mlQtyHtml(m);
            const dot = it.querySelector('.o_pro_ml_dot');
            if (dot) dot.style.background = mlColor(m);
            const sub = it.querySelector('.o_pro_ml_nm small');
            if (sub) sub.textContent = mlSub(m);
        }
        const tot = box.querySelector('.o_pro_ml_tot span:last-child');
        if (tot) {
            const units = new Set(ml.moves.map((x) => x.unit));
            const sum = ml.moves.reduce((a, x) => a + mlSum(x), 0);
            const dem = ml.moves.reduce((a, x) => a + x.demand, 0);
            tot.textContent = `${formatQty(sum)} / ${formatQty(dem)} ${[...units][0] || ''}`;
        }
        const cnt = box.querySelector('.o_pro_ml_bar span');
        if (cnt) {
            cnt.textContent = `${ml.moves.filter((x) => x.picked).length} z ${ml.moves.length} skompletowane`;
        }
    }

    function mlSyncQtyInputs() {
        document.querySelectorAll('.o_pro_ml input[data-act="qty"], .o_pro_dl_sub input[data-act="qty"]').forEach((inp) => {
            if (inp === document.activeElement) return;
            const m = ml.moves.find((x) => x.id === +inp.dataset.mv);
            const l = m && m.lines.find((x) => x.id === +inp.dataset.ln);
            if (l) inp.value = formatQtyInput(l.qty);
        });
    }

    // ---- akcje ----
    function mlFind(el) {
        if (!ml || !el) return {};
        const m = ml.moves.find((x) => x.id === +el.dataset.mv);
        const l = m && el.dataset.ln ? m.lines.find((x) => x.id === +el.dataset.ln) : null;
        return { m, l };
    }

    async function mlRefreshLine(line) {
        const r = await rpcSearchRead('stock.move.line', [['id', '=', line.id]], ML_LINE_FIELDS);
        if (r[0]) {
            const keep = { lotId: line.lotId, exp: line.exp, expRaw: line.expRaw, removal: line.removal };
            Object.assign(line, mlMakeLine(r[0]));
            // serwer czasem zwraca pust\u0105 dat\u0119 tu\u017c po zapisie - przy tej samej partii zostawiamy poprzedni\u0105
            if (!line.exp && line.lotId === keep.lotId) {
                line.exp = keep.exp;
                line.expRaw = keep.expRaw;
                if (!line.removal) line.removal = keep.removal;
            }
        }
    }

    function mlToggle(id) {
        ml.open = ml.open === id ? null : id;
        ml.picker = null;
        ml.destPicker = null;
        ml.palPicker = null;
        ml.sortOpen = false;
        ml.err = '';
        ml.rev++;
        scanMobileList();
        if (ml.open !== null) {
            const it = document.querySelector(`.o_pro_ml_item[data-mv="${ml.open}"]`);
            if (it && it.scrollIntoView) it.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
    }

    // wydanie z nawa\u017calni do magazynu: przy ilo\u015bci > 0 trzeba wskaza\u0107 "Przechowuj w", inaczej nie wolno skompletowa\u0107
    function mlNeedsDest(m) {
        if (!mlHideQuarDest() || !mlToWh()) return false;
        return m.lines.some((l) => l.qty > 0 && !isNaw(l.dest) && (!l.dest || mlDestIsDefault(l)));
    }

    function mlDestBlocked(m) {
        // bez komunikatu - tylko kr\u00f3tkie czerwone pod\u015bwietlenie pola "Przechowuj w" (telefon i komputer)
        const desk = !!document.querySelector('.o_pro_dl_on') && typeof dlIsOpen === 'function';
        if (desk) {
            // komputer: rozwijamy szczeg\u00f3\u0142y surowca, je\u015bli s\u0105 zwini\u0119te
            if (!dlIsOpen(m.id)) dlToggle(m.id);
        } else {
            const it = document.querySelector(`.o_pro_ml_item[data-mv="${m.id}"]`);
            if (it && !it.classList.contains('open')) ml.open = m.id; // pokazujemy pozycj\u0119, \u017ceby by\u0142o wida\u0107 brakuj\u0105ce pole
            mlBump(ml);
        }
        setTimeout(() => {
            const sel = desk
                ? `.o_pro_dl_sub[data-mv="${m.id}"] [data-act="destcombo"]`
                : `.o_pro_ml_item[data-mv="${m.id}"] [data-act="destcombo"]`;
            const all = [...document.querySelectorAll(sel)];
            const bad = all.filter((b) => b.classList.contains('o_pro_dl_unset'));
            (bad.length ? bad : all).forEach((b) => {
                b.classList.add('o_pro_ml_flash');
                setTimeout(() => b.classList.remove('o_pro_ml_flash'), 900);
            });
            if (desk && all[0] && all[0].scrollIntoView) all[0].scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }, 60);
    }

    function mlTogglePicked(m, cb) {
        if (cb.checked && mlNeedsDest(m)) {
            cb.checked = false;
            if (cb.blur) cb.blur(); // aktywny input blokuje przerysowanie listy
            mlDestBlocked(m);
            return;
        }
        const next = cb.checked;
        const prev = m.picked;
        m.picked = next;
        mlUpdateHeader(m);
        mlQueue(async () => {
            try {
                await rpcWrite('stock.move', [m.id], { picked: next });
            } catch (e) {
                m.picked = prev;
                cb.checked = prev;
                mlUpdateHeader(m);
                throw e;
            }
        });
    }

    function mlSetQty(m, l, input, forced) {
        let v = forced != null ? forced : parseQty(input.value);
        if (v == null || v < 0) v = 0;
        v = Math.round(v * 1000) / 1000;
        const prev = l.saved;
        input.value = formatQtyInput(v);
        l.qty = v;
        mlUpdateHeader(m);
        if (Math.abs(v - prev) < 1e-9) return;
        mlQueue(async () => {
            try {
                await rpcWrite('stock.move.line', [l.id], { quantity: v });
                await mlRefreshLine(l);
            } catch (e) {
                l.qty = l.saved;
                mlSyncQtyInputs();
                mlUpdateHeader(m);
                throw e;
            }
            mlSyncQtyInputs();
            mlUpdateHeader(m);
        });
    }

    function mlMax(m, l, input) {
        mlQueue(async () => {
            await mlFetchQuants(m.productId); // \u015bwie\u017cy stan tu\u017c przed wpisaniem
            const q = mlQuantFor(m, l);
            if (!q) return;
            const v = Math.round(q.quantity * 1000) / 1000;
            l.qty = v;
            mlUpdateHeader(m);
            try {
                await rpcWrite('stock.move.line', [l.id], { quantity: v });
                await mlRefreshLine(l);
            } catch (e) {
                l.qty = l.saved;
                mlSyncQtyInputs();
                mlUpdateHeader(m);
                throw e;
            }
            mlSyncQtyInputs();
            mlUpdateHeader(m);
            if (input && input.isConnected) input.value = formatQtyInput(l.qty);
        });
    }

    function mlSetPallet(m, l, sel) {
        if (sel.value === 'cur') return;
        const qs = ml.quants.get(m.productId);
        const q = qs && qs.list && qs.list[+sel.value];
        if (!q) return;
        const my = ml;
        mlQueue(async () => {
            try {
                await rpcWrite('stock.move.line', [l.id], {
                    location_id: q.locId,
                    lot_id: q.lotId || false,
                    package_id: q.pkgId || false,
                    owner_id: q.ownerId || false,
                });
            } finally {
                await mlRefreshLine(l).catch(() => {});
                if (ml === my) mlBump(my);
            }
        });
    }

    function mlHideQuarDest() {
        return !!(ml && ml.info && isNaw(ml.info.srcName));
    }
    // klucz pami\u0119ci podr\u0119cznej wynik\u00f3w: osobno dla transfer\u00f3w z nawa\u017calni (bez kwarantanny)
    function mlDestKey(name) {
        return (mlHideQuarDest() ? 'nq:' : '') + name;
    }

    // domena listy miejsc "Przechowuj w" (wsp\u00f3lna dla podpowiedzi, okna "Wyszukaj wi\u0119cej" i wyszukiwania dok\u0142adnego)
    function mlLocDomain(name, exact) {
        // tylko lokacje WH/... oraz BAZ/Zapasy... (\u017ceby dopu\u015bci\u0107 wszystkie wewn\u0119trzne - usu\u0144 t\u0119 lini\u0119 i zostaw tylko usage = internal)
        const dom = [['usage', '=', 'internal'], '|', ['complete_name', '=ilike', 'WH/%'], ['complete_name', '=ilike', 'BAZ/Zapasy%']];
        // transfer z nawa\u017calni: nie podpowiadamy lokalizacji w kwarantannie
        if (mlHideQuarDest()) dom.push(['complete_name', 'not ilike', 'kwarantanna']);
        if (exact) {
            if (name) dom.push(['complete_name', 'ilike', name]);
        } else {
            // s\u0142owa z "-" / "!" na pocz\u0105tku wykluczaj\u0105 miejsca z tym fragmentem nazwy
            const { pos, neg } = mlLocTerms(name);
            pos.forEach((alts) => {
                for (let i = 1; i < alts.length; i++) dom.push('|'); // alternatywy jednego s\u0142owa \u0142\u0105czone OR
                alts.forEach((a) => dom.push(['complete_name', 'ilike', a]));
            });
            neg.forEach((t) => dom.push(['complete_name', 'not ilike', t]));
        }
        return dom;
    }

    // Numery miejsc: "1102" i "1 10 2" znajduj\u0105 "1-10-2".
    // - kilka liczb po spacji ("1 10 2") = jedno s\u0142owo "1-10-2" (albo "1.10.2" - daty nawa\u017calni typu 13.11.2026),
    // - jedna d\u0142u\u017csza liczba ("1102") = wszystkie mo\u017cliwe podzia\u0142y my\u015blnikami (1102, 1-102, 11-02, 1-10-2, 1-1-0-2 ...).
    // Zwraca { pos: [[alternatywy s\u0142owa], ...], neg: [s\u0142owa wykluczaj\u0105ce] }.
    function mlDigitSplits(d) {
        if (d.length < 3 || d.length > 7) return [d];
        const out = [];
        for (let mask = 0; mask < 1 << (d.length - 1); mask++) {
            let s = d[0];
            for (let i = 1; i < d.length; i++) s += (mask & (1 << (i - 1)) ? '-' : '') + d[i];
            out.push(s);
        }
        return out;
    }
    function mlLocTerms(q) {
        const { pos, neg } = mlTerms(q);
        const out = [];
        let run = [];
        const flush = () => {
            if (run.length > 1) out.push([run.join('-'), run.join('.')]);
            else if (run.length === 1) out.push(mlDigitSplits(run[0]));
            run = [];
        };
        pos.forEach((t) => {
            if (/^\d+$/.test(t)) run.push(t);
            else {
                flush();
                out.push([t]);
            }
        });
        flush();
        return { pos: out, neg };
    }

    async function mlSearchLoc(name, limit, exact) {
        const my = ml;
        const dom = mlLocDomain(name, exact);
        const res = await mlWithTimeout(
            rpcSearchRead('stock.location', dom, ['complete_name'], { limit: limit || 20, order: 'complete_name' }),
            12000
        );
        const rows = res.map((r) => [r.id, r.complete_name]);
        if (my) rows.forEach((r) => my.locMap.set(r[1], r[0]));
        return rows;
    }

    function mlFillDatalist(id, rows) {
        const dl = document.getElementById(id);
        if (!dl) return;
        dl.innerHTML = rows.map((r) => `<option value="${mlEsc(r[1])}"></option>`).join('');
    }

    function mlSuggestDest(input, name) {
        const my = ml;
        clearTimeout(my.destTimer);
        my.destTimer = setTimeout(async () => {
            try {
                const rows = await mlSearchLoc(name, 25);
                if (ml === my) mlFillDatalist(`o_pro_ml_dl_${input.dataset.ln}`, rows);
            } catch (e) {
                console.warn('[Odoo Pro] lista mobilna: podpowiedzi lokalizacji nieudane', e);
            }
        }, 250);
    }

    function mlSetDest(m, l, input, forcedId) {
        const val = input.value.trim();
        if (forcedId == null && (!val || val === l.dest)) {
            input.value = l.dest;
            return;
        }
        const my = ml;
        mlQueue(async () => {
            let id = forcedId != null ? forcedId : my.locMap.get(val);
            if (!id) {
                const rows = await mlSearchLoc(val, 5, true);
                const ex = rows.find((r) => r[1] === val);
                id = ex && ex[0];
            }
            if (!id) {
                my.err = `Nie znaleziono lokalizacji: ${val}`;
                input.value = l.dest;
                mlBump(my);
                return;
            }
            try {
                await rpcWrite('stock.move.line', [l.id], { location_dest_id: id });
            } finally {
                await mlRefreshLine(l).catch(() => {});
                if (ml === my) mlBump(my);
            }
        });
    }

    function mlAdd(m, quant, qty) {
        const my = ml;
        mlQueue(async () => {
            const vals = {
                move_id: m.id,
                picking_id: my.pickingId,
                product_id: m.productId,
                product_uom_id: m.unitId,
                location_id: quant ? quant.locId : m.srcId,
                location_dest_id: m.destId,
                quantity: qty || 0,
            };
            if (quant) {
                vals.lot_id = quant.lotId || false;
                vals.package_id = quant.pkgId || false;
                vals.owner_id = quant.ownerId || false;
            }
            let id = await rpcCall('stock.move.line', 'create', [vals]);
            if (Array.isArray(id)) id = id[0];
            if (quant && isCustomerLot(quant.lot)) mlCustKeepAdd(id); // dodane r\u0119cznie - nie zdejmujemy
            const r = await rpcSearchRead('stock.move.line', [['id', '=', id]], ML_LINE_FIELDS);
            if (r[0]) m.lines.push(mlMakeLine(r[0]));
            my.err = '';
            if (ml === my) mlBump(my);
        });
    }

    // ---- Paczka docelowa (stock.package) i Jednostka ----
    function mlPkgDomain(l) {
        const d = l.destId;
        return [
            '|', '|',
            ['location_id', '=', d],
            ['id', '=', l.pkgId || 0],
            '&',
            ['location_id', '=', false],
            '|',
            ['move_line_ids', '=', false],
            ['move_line_ids.location_dest_id', '=', d],
        ];
    }

    async function mlSearchPkg(l, name, limit) {
        const rows = await rpcCall('stock.package', 'name_search', [], {
            name,
            args: mlPkgDomain(l),
            limit: limit || 20,
        });
        rows.forEach((r) => ml.pkgMap.set(r[1], r[0]));
        return rows;
    }

    function mlSuggestPkg(input, l, name) {
        const my = ml;
        clearTimeout(my.pkgTimer);
        my.pkgTimer = setTimeout(async () => {
            try {
                const rows = await mlSearchPkg(l, name, 25);
                if (ml === my) mlFillDatalist(`o_pro_ml_pl_${input.dataset.ln}`, rows);
            } catch (e) {
                console.warn('[Odoo Pro] lista mobilna: podpowiedzi paczek nieudane', e);
            }
        }, 250);
    }

    function mlSetPkg(m, l, input) {
        const val = input.value.trim();
        if (val === (l.pkg || '')) return;
        const my = ml;
        mlQueue(async () => {
            let id = false;
            if (val) {
                id = my.pkgMap.get(val);
                if (!id) {
                    const rows = await mlSearchPkg(l, val, 5);
                    const ex = rows.find((r) => r[1] === val);
                    id = ex && ex[0];
                }
                if (!id) {
                    my.err = `Nie znaleziono paczki: ${val}`;
                    input.value = l.pkg || '';
                    mlBump(my);
                    return;
                }
            }
            try {
                await rpcWrite('stock.move.line', [l.id], { result_package_id: id });
                my.err = '';
            } finally {
                await mlRefreshLine(l).catch(() => {});
                mlBump(my);
            }
        });
    }

    function mlSetUom(m, l, sel) {
        const id = +sel.value;
        if (!id || id === l.uomId) return;
        const my = ml;
        mlQueue(async () => {
            try {
                await rpcWrite('stock.move.line', [l.id], { product_uom_id: id });
                my.err = '';
            } finally {
                await mlRefreshLine(l).catch(() => {});
                mlBump(my);
            }
        });
    }

    function mlDelete(m, l) {
        if (!window.confirm('Usun\u0105\u0107 t\u0119 pozycj\u0119?')) return;
        const my = ml;
        mlQueue(async () => {
            await rpcCall('stock.move.line', 'unlink', [[l.id]]);
            m.lines = m.lines.filter((x) => x.id !== l.id);
            if (ml === my) mlBump(my);
        });
    }

    // Enter w polu wyszukiwania "Przechowuj w": szukamy od razu (bez czekania na op\u00f3\u017anienie) i wybieramy pierwsze miejsce z listy
    async function mlDestEnter(input) {
        const my = ml;
        if (!my || my.destPicker == null) return;
        clearTimeout(my.destTimer);
        const seq = (my.destSeq = (my.destSeq || 0) + 1);
        let rows;
        try {
            rows = await mlSearchLoc(input.value.trim(), 30);
        } catch (e) {
            console.warn('[Odoo Pro] lista mobilna: wyszukiwanie miejsc nieudane', e);
            return;
        }
        if (ml !== my || my.destSeq !== seq || my.destPicker == null || !rows.length) return;
        const m = my.moves.find((x) => x.id === my.destMv);
        const l = m && m.lines.find((x) => x.id === my.destPicker);
        if (!l) return;
        my.destPicker = null;
        my.destRes = rows;
        // fokus w polu blokuje przerysowanie wiersza (\u017ceby nie zgubi\u0107 wpisywanego tekstu) - zdejmujemy go, \u017ceby okno si\u0119 zamkn\u0119\u0142o
        if (input && input.blur) input.blur();
        mlSetDest(m, l, { value: rows[0][1] }, rows[0][0]);
        mlBump(my);
    }

    // Enter przechwytujemy na oknie (przed obs\u0142ug\u0105 klawiszy w Odoo i innymi nas\u0142uchami)
    window.addEventListener(
        'keydown',
        (ev) => {
            const t = ev.target;
            if (ev.key !== 'Enter' || ev.isComposing || !t || !t.matches || !t.matches('input[data-act="destfilter"]')) return;
            ev.preventDefault();
            ev.stopImmediatePropagation();
            mlDestEnter(t).catch((e) => console.warn('[Odoo Pro] Enter w "Przechowuj w" nieudany', e));
        },
        true
    );

    // ---- zdarzenia (delegowane na kontenerze listy) ----
    function mlOnClick(ev) {
        const a = ev.target.closest && ev.target.closest('[data-act]');
        if (!a || !ml) return;
        const act = a.dataset.act;
        if (act === 'toggle') {
            if (ev.target.closest('.o_pro_ml_chk')) return;
            mlToggle(+a.dataset.mv);
            return;
        }
        if (act === 'wheremore') {
            const id = +a.dataset.mv;
            if (ml.whereMore.has(id)) ml.whereMore.delete(id);
            else ml.whereMore.add(id);
            mlBump(ml);
            return;
        }
        if (act === 'sortmenu') {
            ml.sortOpen = !ml.sortOpen;
            mlBump(ml);
            return;
        }
        if (act === 'msort') {
            ml.msort = a.dataset.sort || 'default';
            ml.sortOpen = false;
            mlBump(ml);
            return;
        }
        const { m, l } = mlFind(a);
        if (!m) return;
        if (act === 'max' && l) {
            ev.preventDefault();
            const input = a.parentElement.querySelector('input[data-act="qty"]');
            mlMax(m, l, input);
        } else if (act === 'delmove') {
            ev.preventDefault();
            mlDeleteMove(m);
        } else if (act === 'add') {
            ml.picker = m.id;
            ml.err = '';
            mlBump(ml);
            const pk = document.querySelector(`.o_pro_ml_item[data-mv="${m.id}"] .o_pro_ml_pk`);
            if (pk && pk.scrollIntoView) pk.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            setTimeout(() => {
                const inp = document.querySelector('.o_pro_dl_mdl input[data-act="pkfilter"]');
                if (inp) inp.focus();
            }, 50);
        } else if (act === 'destsuggest' && l) {
            ev.preventDefault();
            const q = mlSuggestDestQuant(m);
            if (q) mlSetDest(m, l, { value: '' }, q.locId);
        } else if (act === 'destopen' && l) {
            const base = mlDestBase(l);
            ml.destPicker = l.id;
            ml.destMv = m.id;
            ml.destRes = mlDestCache.get(mlDestKey(base)) || null; // zapami\u0119tana lista - okno od razu pe\u0142ne
            ml.destErr = '';
            ml.err = '';
            mlBump(ml);
            mlDestSearch(base, true);
            setTimeout(() => {
                const inp = document.querySelector('.o_pro_ml input[data-act="destfilter"], .o_pro_dl_sub input[data-act="destfilter"]');
                if (inp) inp.focus();
            }, 50);
        } else if (act === 'destretry' && l) {
            ml.destRes = null;
            ml.destErr = '';
            const inp = document.querySelector('.o_pro_ml input[data-act="destfilter"], .o_pro_dl_sub input[data-act="destfilter"]');
            mlDestSearch(inp ? inp.value.trim() : '', true);
            mlBump(ml);
        } else if (act === 'destclose') {
            // t\u0142o okna modalnego (desktop) zamyka okno tylko po klikni\u0119ciu w samo t\u0142o
            if (a.classList.contains('o_pro_dl_pm') && ev.target !== a) return;
            ml.destPicker = null;
            mlBump(ml);
        } else if (act === 'destpick' && l) {
            ml.destPicker = null;
            mlSetDest(m, l, { value: a.dataset.nm }, +a.dataset.lid);
            mlBump(ml);
        } else if (act === 'pkclose') {
            // t\u0142o okna modalnego (desktop) zamyka okno tylko po klikni\u0119ciu w samo t\u0142o
            if (a.classList.contains('o_pro_dl_pm') && ev.target !== a) return;
            ml.picker = null;
            mlBump(ml);
        } else if (act === 'pkpick') {
            const qs = ml.quants.get(m.productId);
            const quant = qs && qs.list && qs.list[+a.dataset.qi];
            ml.picker = null;
            mlAdd(m, quant || null);
            mlBump(ml);
        } else if (act === 'addempty') {
            ml.picker = null;
            mlAdd(m, null);
            mlBump(ml);
        } else if (act === 'palopen' && l) {
            ml.palPicker = l.id;
            ml.destPicker = null;
            ml.picker = null;
            ml.err = '';
            mlBump(ml);
            setTimeout(() => {
                const inp = document.querySelector('.o_pro_dl_mdl input[data-act="pkfilter"]');
                if (inp) inp.focus();
            }, 50);
        } else if (act === 'palclose') {
            // t\u0142o okna modalnego zamyka okno tylko po klikni\u0119ciu w samo t\u0142o
            if (a.classList.contains('o_pro_dl_pm') && ev.target !== a) return;
            ml.palPicker = null;
            mlBump(ml);
        } else if (act === 'palpick' && l) {
            ml.palPicker = null;
            mlSetPallet(m, l, { value: a.dataset.qi });
            mlBump(ml);
        } else if (act === 'del' && l) {
            ev.preventDefault();
            mlDelete(m, l);
        }
    }

    // Enter w polu Ilo\u015b\u0107: zapisuje ilo\u015b\u0107, zaznacza surowiec jako skompletowany i zwija pozycj\u0119
    function mlOnKeydown(ev) {
        const t = ev.target;
        if (ev.key !== 'Enter' || ev.isComposing || !ml || !t || !t.dataset || t.dataset.act !== 'qty') return;
        ev.preventDefault();
        const { m, l } = mlFind(t);
        if (!m || !l) return;
        const v = parseQty(t.value);
        l.qty = v == null || v < 0 ? 0 : v; // warto\u015b\u0107 z pola liczy si\u0119 do sprawdzenia miejsca docelowego
        if (mlNeedsDest(m)) {
            t.blur();
            mlDestBlocked(m);
            return;
        }
        t.blur(); // zdarzenie change zapisuje ilo\u015b\u0107 (kolejka zapis\u00f3w trzyma kolejno\u015b\u0107)
        if (!m.picked && !mlReadOnly() && ml.info.state !== 'draft') mlTogglePicked(m, { checked: true });
        if (ml.open === m.id) mlToggle(m.id);
        else mlBump(ml);
    }

    function mlOnChange(ev) {
        const t = ev.target;
        const act = t.dataset && t.dataset.act;
        if (!act || !ml) return;
        const { m, l } = mlFind(t);
        if (!m) return;
        if (act === 'pick') {
            mlTogglePicked(m, t);
            if (t.checked && ml.open === m.id) {
                if (t.blur) t.blur(); // aktywny input blokuje przerysowanie listy
                mlToggle(m.id); // zaznaczone = skompletowane: zwijamy szczeg\u00f3\u0142y
            } else if (t.checked && typeof dlIsOpen === 'function' && dlIsOpen(m.id)) {
                if (t.blur) t.blur();
                dlToggle(m.id); // desktop: to samo, rozwini\u0119cie trzyma dlOpenId
            }
        }
        else if (act === 'qty' && l) mlSetQty(m, l, t);
        else if (act === 'dest' && l) mlSetDest(m, l, t);
        else if (act === 'pkg' && l) mlSetPkg(m, l, t);
        else if (act === 'uom' && l) mlSetUom(m, l, t);
        // po wyborze z listy zdejmujemy fokus, \u017ceby widok m\u00f3g\u0142 si\u0119 od\u015bwie\u017cy\u0107
        if (t.tagName === 'SELECT') t.blur();
    }

    function mlOnInput(ev) {
        const t = ev.target;
        const act = t.dataset && t.dataset.act;
        if (!act || !ml) return;
        if (act === 'mlsearch') {
            // filtrowanie surowc\u00f3w na \u017cywo (bez przerysowania, \u017ceby nie zamkn\u0105\u0107 klawiatury)
            ml.q = t.value;
            const f = t.value.trim().toLowerCase();
            const box = t.closest('.o_pro_ml');
            if (box) {
                let shown = 0;
                box.querySelectorAll('.o_pro_ml_item').forEach((it) => {
                    const hide = !mlMatch(it.dataset.q, f);
                    it.hidden = hide;
                    if (!hide) shown++;
                });
                const no = box.querySelector('.o_pro_ml_nores');
                if (no) no.hidden = shown > 0;
            }
            return;
        }
        if (act === 'destfilter') {
            mlDestSearch(t.value.trim());
            return;
        }
        if (act === 'pkfilter') {
            // filtrowanie listy partii do dodania (bez przerysowania, \u017ceby nie zamkn\u0105\u0107 klawiatury)
            const f = t.value.trim().toLowerCase();
            const box = t.closest('.o_pro_ml_pk');
            if (box) {
                box.querySelectorAll('.o_pro_ml_pk_row').forEach((r) => {
                    r.hidden = !mlMatch(r.dataset.q, f);
                });
            }
            return;
        }
        const { m, l } = mlFind(t);
        if (!m || !l) return;
        if (act === 'qty') {
            // podgl\u0105d sumy na \u017cywo (zapis dopiero po zako\u0144czeniu edycji)
            const v = parseQty(t.value);
            l.qty = v == null || v < 0 ? 0 : v;
            mlUpdateHeader(m);
        } else if (act === 'dest') {
            mlSuggestDest(t, t.value.trim());
        } else if (act === 'pkg') {
            mlSuggestPkg(t, l, t.value.trim());
        }
    }

    function mlOnFocusIn(ev) {
        const t = ev.target;
        const act = t.dataset && t.dataset.act;
        if (!ml || (act !== 'qty' && act !== 'dest' && act !== 'pkg')) return;
        setTimeout(() => {
            if (t.isConnected && t === document.activeElement && t.select) t.select();
        }, 0);
        if (act === 'dest') {
            // na starcie podpowiadamy lokalizacje z tej samej ga\u0142\u0119zi co obecna
            const base = String(t.value || '').split('/').slice(0, -1).join('/');
            mlSuggestDest(t, base || t.value.trim());
        } else if (act === 'pkg') {
            const { l } = mlFind(t);
            if (l) mlSuggestPkg(t, l, '');
        }
    }

    // sygnatura natywnego widoku - zmiana oznacza, \u017ce Odoo prze\u0142adowa\u0142o formularz (np. po "Sprawd\u017a dost\u0119pno\u015b\u0107")
    function mlNativeSig(host) {
        const cur = document.querySelector(
            '.o_form_view.o_action .o_statusbar_status .o_arrow_button_current'
        );
        const arts = host.querySelectorAll('article.o_kanban_record');
        let s = `${cur ? cur.getAttribute('data-value') : ''}#${arts.length}`;
        arts.forEach((a) => {
            const q = a.querySelector(':scope > span:not(.fw-bold)');
            s += '|' + (q ? q.textContent.replace(/\s+/g, '') : '');
        });
        return s;
    }

    // wybiera (lub tworzy) stan listy dla transferu - wsp\u00f3lne dla widoku mobilnego i desktopowego
    function mlUse(pickingId) {
        if (ml && ml.pickingId === pickingId) return;
        ml = mlCache.get(pickingId);
        if (!ml) {
            ml = mlNew(pickingId);
            mlCache.set(pickingId, ml);
            if (mlCache.size > 8) mlCache.delete(mlCache.keys().next().value);
        } else {
            // dane z poprzedniej wizyty pokazujemy od razu, a w tle od\u015bwie\u017camy
            ml.nativeSig = '';
            ml.loadedAt = 0;
            ml.rev++;
        }
    }

    // \u0142adowanie / od\u015bwie\u017canie danych, gdy natywny widok si\u0119 zmieni\u0142 (np. po "Sprawd\u017a dost\u0119pno\u015b\u0107")
    function mlMaybeLoad(pickingId, sig) {
        const now = Date.now();
        if (ml.loading) {
            mlRescanSoon(400); // po zako\u0144czeniu \u0142adowania sprawdzimy, czy widok natywny zn\u00f3w si\u0119 zmieni\u0142
            return;
        }
        if (!ml.loaded) {
            if (now - ml.failedAt > ML_RETRY_MS) {
                ml.nativeSig = sig;
                mlLoad(pickingId);
            }
        } else if (ml.nativeSig !== sig) {
            if (now - ml.loadedAt > ML_REFRESH_MIN_MS) {
                ml.nativeSig = sig;
                mlLoad(pickingId);
            } else {
                mlRescanSoon(ML_REFRESH_MIN_MS - (now - ml.loadedAt) + 60);
            }
        }
    }

    // od\u015bwie\u017cenie wstrzymane limitem czasu - bez kolejnej mutacji DOM nikt by go nie ponowi\u0142
    let mlRescanTimer = 0;
    function mlRescanSoon(ms) {
        if (mlRescanTimer) return;
        mlRescanTimer = setTimeout(() => {
            mlRescanTimer = 0;
            scanMobileList();
            scanDesktopLines();
        }, ms);
    }

    // Nowy surowiec dodany na telefonie: od razu zapisujemy dokument, potwierdzamy nowy ruch (\u017ceby transfer nie zosta\u0142
    // w wersji roboczej) i prze\u0142adowujemy stron\u0119. Po b\u0142\u0119dzie zapisu ponawiamy najwcze\u015bniej po 15 s.
    // Usuni\u0119cie ca\u0142ego surowca: przez natywny widok (kafel -> kosz w oknie), potem zapis przyciskiem "Zapisz r\u0119cznie"
    // (chmurka) i prze\u0142adowanie. Gdy natywnego kosza nie ma - usuwamy ruch przez RPC.
    const mlWait = (fn, ms) =>
        new Promise((res) => {
            const t0 = Date.now();
            const tick = () => {
                const v = fn();
                if (v) return res(v);
                if (Date.now() - t0 > ms) return res(null);
                setTimeout(tick, 100);
            };
            tick();
        });

    // przycisk "Zapisz r\u0119cznie" (chmurka) - jest tylko przy niezapisanych zmianach; przycisk z okna ("Zapisz i zamknij") ma inny hotkey
    function mlSaveBtn() {
        return (
            [...document.querySelectorAll('.o_form_button_save[data-hotkey="s"], .o_form_status_indicator .o_form_button_save')].find(
                (b) => !b.closest('.modal') && !b.closest('.invisible') && b.getClientRects().length
            ) || null
        );
    }

    async function mlDeleteMove(m) {
        if (!window.confirm(`Usun\u0105\u0107 ca\u0142y surowiec \u201e${m.name}\u201d?`)) return;
        const my = ml;
        try {
            const host = document.querySelector('div[name="move_ids"].o_field_stock_move_one2many');
            const arts = host ? [...host.querySelectorAll('article.o_kanban_record')].filter((a) => a.querySelector('.fw-bold')) : [];
            const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim().toLowerCase();
            const key = norm(m.code ? `[${m.code}] ${m.name}` : m.name);
            const same = arts.filter((a) => norm(a.querySelector('.fw-bold').textContent) === key);
            const nth = my.moves.filter((x) => norm(x.code ? `[${x.code}] ${x.name}` : x.name) === key).indexOf(m);
            const art = same[nth] || same[0];
            if (art) {
                const direct = art.querySelector('button[name="delete"]');
                if (direct) direct.click();
                else art.click();
                const del = direct ? { ok: true } : await mlWait(() => document.querySelector('.modal button[name="delete"], .modal .o_form_button_remove'), 2500);
                if (del && del.click) del.click();
                if (del) {
                    // ewentualne potwierdzenie usuni\u0119cia (okno bez formularza)
                    const conf = await mlWait(() => {
                        const d = [...document.querySelectorAll('.modal')].find((x) => !x.querySelector('.o_form_view'));
                        return d && d.querySelector('.modal-footer .btn-primary');
                    }, 800);
                    if (conf) conf.click();
                    await mlWait(() => !document.querySelector('.modal'), 2500);
                    const save = await mlWait(mlSaveBtn, 2000);
                    if (save) {
                        save.click();
                        await mlWait(() => !mlSaveBtn(), 10000);
                    }
                }
            }
            // sprawdzenie w bazie: je\u015bli ruch nadal istnieje, usuwamy go bezpo\u015brednio
            const left = await rpcSearchRead('stock.move', [['id', '=', m.id]], ['state']);
            if (left.length) await rpcCall('stock.move', 'unlink', [[m.id]]);
        } catch (e) {
            console.warn('[Odoo Pro] lista mobilna: usuwanie surowca nieudane', e);
            my.err = 'Nie uda\u0142o si\u0119 usun\u0105\u0107 surowca: ' + (e && e.message ? e.message : e);
            mlBump(my);
            return;
        }
        mlCache.delete(my.pickingId);
        location.reload();
    }

    function scanMobileList() {
        const host = document.querySelector('div[name="move_ids"].o_field_stock_move_one2many');
        if (!host) return;
        const kv = host.querySelector(':scope > .o_kanban_view.o_kanban_mobile');
        if (!kv) return; // widok desktopowy - tabela
        const pickingId = getPickingId();
        if (!pickingId) return;
        mlUse(pickingId);
        mlMaybeLoad(pickingId, mlNativeSig(host));

        // lista nie ma sensu (przyj\u0119cia / pusty transfer) albo dane nie przysz\u0142y - pokazujemy natywne kafle
        const off =
            (ml.loaded && (ml.info.code === 'incoming' || ml.moves.length === 0)) ||
            (!ml.loaded && ml.failedAt > 0);
        host.classList.toggle('o_pro_ml_off', off);
        let box = kv.querySelector(':scope > .o_pro_ml');
        if (off) {
            if (box) box.remove();
            return;
        }
        if (!box) {
            box = document.createElement('div');
            box.className = 'o_pro_ml';
            box.addEventListener('click', mlOnClick);
            box.addEventListener('change', mlOnChange);
            box.addEventListener('input', mlOnInput);
            box.addEventListener('keydown', mlOnKeydown);
            box.addEventListener('focusin', mlOnFocusIn);

            box.addEventListener('focusout', () => setTimeout(scanMobileList, 150));
            const rend = kv.querySelector(':scope > .o_kanban_renderer');
            kv.insertBefore(box, rend || null);
        }
        mlQueueFit();
        const stamp = ml.loaded ? `${ml.uid}:${ml.rev}` : `${ml.uid}:skeleton`;
        if (box.dataset.stamp !== stamp) {
            const a = document.activeElement;
            // u\u017cytkownik w\u0142a\u015bnie co\u015b wpisuje - przerysujemy po wyj\u015bciu z pola
            if (a && box.contains(a) && /^(INPUT|SELECT|TEXTAREA)$/.test(a.tagName)) return;
            box.innerHTML = ml.loaded
                ? mlHtml()
                : '<div class="o_pro_ml_skel"></div><div class="o_pro_ml_skel"></div><div class="o_pro_ml_skel"></div><div class="o_pro_ml_skel"></div>';
            box.dataset.stamp = stamp;
        }
    }

    // ---- Wydania / wewn\u0119trzne (desktop): pozycje "Skompletuj z" bezpo\u015brednio pod wierszem surowca ----
    // Zast\u0119puje okno "Szczeg\u00f3\u0142y": pod ka\u017cdym surowcem w tabeli ruch\u00f3w pokazujemy jego linie (stock.move.line):
    // Skompletuj z (partia/miejsce), Przechowuj w, Ilo\u015b\u0107 + MAX + Reszta, Usu\u0144, + Dodaj pozycj\u0119.
    // Dane i zapisy: wsp\u00f3lna warstwa z mobiln\u0105 list\u0105 (ml*, RPC bezpo\u015brednio do stock.move.line).
    // W wierszu surowca kolumny Ilo\u015b\u0107 / Numery seryjne / Skompletowano pokazuj\u0105 nasze, zawsze aktualne warto\u015bci
    // (nak\u0142adka CSS ::after - natywne kom\u00f3rki Odoo zostaj\u0105 nietkni\u0119te, wi\u0119c textContent si\u0119 nie zmienia).
    const DL_HOST_SEL = 'div[name="move_ids"].o_field_stock_move_one2many';
    const dlBound = new WeakSet();
    let dlOpenId = null; // tylko jeden rozwini\u0119ty surowiec naraz; po od\u015bwie\u017ceniu strony wszystkie zwini\u0119te
    const dlIsOpen = (id) => dlOpenId === id;
    const dlSetAttr = (el, k, v) => {
        if (el.getAttribute(k) !== v) el.setAttribute(k, v);
    };

    function dlState(m) {
        const s = mlSum(m);
        if (!(s > 1e-9)) return 'none';
        if (s < m.demand - 1e-9) return 'part';
        return 'ok';
    }

    // partie jak natywne znaczniki Odoo ("miejsce - partia"), z ilo\u015bci\u0105 i jednostk\u0105 po my\u015blniku
    function dlTagsHtml(m) {
        // jedna partia -> bez ilo\u015bci; transfer z NAW na WH -> bez lokalizacji z nawa\u017calni (sam numer partii)
        const single = m.lines.length === 1;
        const hideNaw = mlToWh();
        return m.lines
            .map((l) => {
                const unit = l.uom || m.unit;
                const parts = [];
                if (!(hideNaw && isNaw(l.loc) && l.lot)) parts.push(mlSrcLoc(l.loc));
                if (l.lot) parts.push(l.lot);
                // "Przechowuj w" ustawione na konkretne miejsce -> sama strza\u0142ka i miejsce za numerem partii (bez my\u015blnika)
                let label = parts.join(' - ');
                if (l.dest && !isNaw(l.dest) && !mlDestIsDefault(l)) label = `${label ? label + ' ' : ''}\u2192 ${mlDestLabel(l.dest)}`;
                if (!single) label += `${label ? ' - ' : ''}${formatQty(l.qty)}${unit ? ' ' + unit : ''}`;
                return (
                    `<span class="o_tag d-inline-flex align-items-center mw-100 o_badge badge rounded-pill o_tag_color_0" title="${mlEsc(label)}">` +
                    `<div class="o_tag_badge_text text-truncate">${mlEsc(label)}</div></span>`
                );
            })
            .join('');
    }

    // ---- zapami\u0119tany wygl\u0105d wierszy mi\u0119dzy prze\u0142adowaniami strony ----
    // Dane z bazy doci\u0105gaj\u0105 si\u0119 dopiero po za\u0142adowaniu strony. \u017beby kolory ilo\u015bci, partie i przycisk "Pozycje"
    // nie pojawia\u0142y si\u0119 z op\u00f3\u017anieniem (i wiersze nie zmienia\u0142y wysoko\u015bci), ostatni znany wygl\u0105d wierszy trzymamy
    // w localStorage i nak\u0142adamy go synchronicznie przy pierwszym malowaniu; po pobraniu danych jest korygowany.
    const DL_PRE_KEY = 'odooPro.dlPre';
    let dlPreStore = null;
    let dlPreTimer = 0;
    function dlPreLoad() {
        if (dlPreStore) return dlPreStore;
        try {
            dlPreStore = JSON.parse(localStorage.getItem(DL_PRE_KEY)) || {};
        } catch (e) {
            dlPreStore = {};
        }
        return dlPreStore;
    }
    function dlPreSave() {
        if (dlPreTimer) return;
        dlPreTimer = setTimeout(() => {
            dlPreTimer = 0;
            try {
                const st = dlPreLoad();
                Object.keys(st)
                    .sort((a, b) => st[b].ts - st[a].ts)
                    .slice(15)
                    .forEach((id) => delete st[id]);
                localStorage.setItem(DL_PRE_KEY, JSON.stringify(st));
            } catch (e) {
                /* brak dost\u0119pu do localStorage - po prostu bez zapami\u0119tywania */
            }
        }, 400);
    }
    // numer transferu z nag\u0142\u00f3wka formularza (np. WH/INT/00085) - dost\u0119pny od razu, zanim adres strony dostanie id
    function dlPickingName() {
        const el = document.querySelector('.o_form_view div[name="name"]');
        if (!el) return '';
        const inp = el.querySelector('input');
        return (inp ? inp.value : el.textContent).trim();
    }
    // nawigacja z listy: adres jest jeszcze bez id transferu, wi\u0119c id odnajdujemy po zapami\u0119tanej nazwie
    function dlPreIdByName() {
        const name = dlPickingName();
        if (!name) return null;
        const st = dlPreLoad();
        const id = Object.keys(st).find((k) => st[k] && st[k].name === name);
        return id ? +id : null;
    }
    function dlPreReset(pickingId) {
        dlPreLoad()[pickingId] = { ts: Date.now(), name: dlPickingName(), rows: {} };
        dlPreSave();
    }
    function dlPrePut(pickingId, key, entry) {
        const st = dlPreLoad();
        const rec = st[pickingId] || (st[pickingId] = { ts: 0, rows: {} });
        rec.ts = Date.now();
        if (!rec.name) rec.name = dlPickingName();
        rec.rows[key] = entry;
        dlPreSave();
    }
    // zwraca true, gdy by\u0142 zapami\u0119tany wygl\u0105d tego transferu i zosta\u0142 na\u0142o\u017cony na wiersze
    function dlPreApply(table, pickingId) {
        const rec = dlPreLoad()[pickingId];
        if (!rec) return false;
        const nm = dlPickingName();
        if (rec.name && nm && rec.name !== nm) return false; // adres jeszcze ze starym id - to inny transfer
        const seen = new Map();
        let any = false;
        table.querySelectorAll('tbody > tr.o_data_row').forEach((row) => {
            const a = row.querySelector('td[name="product_id"] a[href*="/product.product/"]');
            const mt = a && a.getAttribute('href').match(/product\.product\/(\d+)/);
            if (!mt) return;
            const k = seen.get(mt[1]) || 0;
            seen.set(mt[1], k + 1);
            const e = rec.rows[`${mt[1]}:${k}`];
            if (!e) return;
            any = true;
            const dtd0 = row.querySelector('td[name="product_uom_qty"]');
            if (dtd0 && e.d) {
                dtd0.classList.add('o_pro_dl_dcell');
                dlSetAttr(dtd0, 'data-pro-d', e.d);
            }
            const qtd = row.querySelector('td[name="quantity"]');
            if (qtd) {
                qtd.classList.add('o_pro_dl_qcell');
                dlSetAttr(qtd, 'data-pro-q', e.q);
                dlSetAttr(qtd, 'data-pro-qs', e.s);
            }
            const ltd = row.querySelector('td[name="lot_ids"]');
            if (ltd) {
                ltd.classList.add('o_pro_dl_lcell');
                let box = ltd.querySelector(':scope > .o_pro_dl_tags');
                if (!box) {
                    box = document.createElement('div');
                    box.className = 'o_pro_dl_tags d-inline-flex flex-wrap gap-1 mw-100';
                    ltd.appendChild(box);
                }
                if (box.innerHTML !== e.t) box.innerHTML = e.t;
            }
            const ptd = row.querySelector('td[name="picked"]');
            if (ptd) {
                ptd.classList.add('o_pro_dl_pcell');
                let lab = ptd.querySelector(':scope > .o_pro_dl_chk');
                if (!lab) {
                    lab = document.createElement('label');
                    lab.className = 'o_pro_dl_chk';
                    lab.innerHTML = '<input type="checkbox" class="form-check-input" data-act="pick" aria-label="Skompletowano">';
                    ptd.appendChild(lab);
                    const cb = lab.querySelector('input');
                    cb.checked = !!e.p;
                    cb.disabled = true; // do czasu pobrania danych nic nie klikamy
                }
            }
        });
        return any;
    }

    // ---- wiersz surowca w natywnej tabeli ----
    function dlDecorate(row, m) {
        const open = dlIsOpen(m.id);
        const ro = mlReadOnly();
        row.dataset.proMv = String(m.id);
        row.dataset.proQty = String(Math.round(mlSum(m) * 1000) / 1000);

        const qtd = row.querySelector('td[name="quantity"]');
        if (qtd) {
            qtd.classList.add('o_pro_dl_qcell');
            dlSetAttr(qtd, 'data-pro-q', formatQty(mlSum(m)));
            dlSetAttr(qtd, 'data-pro-qs', dlState(m));
        }
        const ltd = row.querySelector('td[name="lot_ids"]');
        if (ltd) {
            ltd.classList.add('o_pro_dl_lcell');
            let box = ltd.querySelector(':scope > .o_pro_dl_tags');
            if (!box) {
                box = document.createElement('div');
                box.className = 'o_pro_dl_tags d-inline-flex flex-wrap gap-1 mw-100';
                ltd.appendChild(box);
            }
            const th = dlTagsHtml(m);
            if (box.innerHTML !== th) box.innerHTML = th;
        }
        const ptd = row.querySelector('td[name="picked"]');
        if (ptd) {
            ptd.classList.add('o_pro_dl_pcell');
            let lab = ptd.querySelector(':scope > .o_pro_dl_chk');
            if (!lab) {
                lab = document.createElement('label');
                lab.className = 'o_pro_dl_chk';
                lab.innerHTML = '<input type="checkbox" class="form-check-input" data-act="pick" aria-label="Skompletowano">';
                ptd.appendChild(lab);
            }
            const cb = lab.querySelector('input');
            dlSetAttr(cb, 'data-mv', String(m.id));
            if (cb.checked !== m.picked && cb !== document.activeElement) cb.checked = m.picked;
            if (cb.disabled !== ro) cb.disabled = ro;
        }
        // transfer z nawa\u017calni: gdy popyt = 0, w kolumnie popytu pokazujemy (tylko informacyjnie) stan na nawa\u017calni
        const dtd = row.querySelector('td[name="product_uom_qty"]');
        let dShown = '';
        if (dtd) {
            const qs = ml.quants.get(m.productId);
            const show = isNaw(ml.info.srcName) && !(m.demand > 1e-9) && qs && qs.list;
            if (show) {
                const avail = qs.list.reduce((a, x) => a + (x.quantity || 0), 0);
                dtd.classList.add('o_pro_dl_dcell');
                dShown = formatQty(avail);
                dlSetAttr(dtd, 'data-pro-d', dShown);
                dlSetAttr(dtd, 'title', 'Stan na nawa\u017calni (informacyjnie)');
                row.dataset.proDemand = String(Math.round(avail * 1000) / 1000);
            } else if (dtd.classList.contains('o_pro_dl_dcell')) {
                dtd.classList.remove('o_pro_dl_dcell');
                dtd.removeAttribute('data-pro-d');
                dtd.removeAttribute('title');
                delete row.dataset.proDemand;
            }
        }
        row.classList.toggle('o_pro_dl_open', open);
        if (ml.loaded && row.dataset.proKey) {
            dlPrePut(ml.pickingId, row.dataset.proKey, {
                q: formatQty(mlSum(m)),
                s: dlState(m),
                t: dlTagsHtml(m),
                p: m.picked ? 1 : 0,
                d: dShown,
            });
        }
    }

    // ---- HTML pozycji ----
    function dlLineHtml(m, l, qs, ro, showDest) {
        const q = mlQuantFor(m, l);
        const unit = l.uom || m.unit;
        const ids = `data-mv="${m.id}" data-ln="${l.id}"`;
        const curLabel = l.lot
            ? `${mlSrcLoc(l.loc)} - ${l.lot}`
            : `${mlSrcLoc(l.loc)} \u2014 wybierz parti\u0119`;
        let pick = q
            ? mlQuantRowHtml(
                  q.exp || !l.exp ? q : Object.assign({}, q, { exp: l.exp }),
                  `data-act="${ro ? 'none' : 'palopen'}" ${ids}`,
                  ' o_pro_ml_cur',
                  true
              )
            : `<button type="button" class="o_pro_ml_pk_row o_pro_ml_cur" data-act="${ro ? 'none' : 'palopen'}" ${ids}>` +
              `<span class="l"><b>${mlEsc(curLabel)}</b>${l.exp ? `<small>Wa\u017cno\u015b\u0107: ${mlEsc(l.exp)}</small>` : ''}</span></button>`;
        if (ro) pick = pick.replace('<button', '<div').replace('</button>', '</div>').replace(/ type="button"/, '');

        let dest = '';
        let destPanel = '';
        const noDest = !showDest;
        if (showDest && !isNaw(l.dest)) {
            if (ro) {
                dest = `<div class="o_pro_ml_v">${mlEsc(mlDestLabel(l.dest)) || '\u2014'}</div>`;
            } else {
                dest =
                    ddComboHtml(l, ids, mlDestIsDefault(l) || !l.dest) +
                    mlSuggestBtnHtml(m, l, ids);
                if (ml.destPicker === l.id) destPanel = mlDestModalHtml(m, l);
            }
        }
        const panel = !ro && ml.palPicker === l.id ? mlPalModalHtml(m, l, qs) : '';

        const unitOk = q && (!unit || !q.unit || unit === q.unit);
        const qty = ro
            ? `<span class="o_pro_dl_ro">${formatQty(l.qty)}</span>`
            : `<input class="o_pro_ml_in o_pro_dl_qty" type="text" inputmode="decimal" autocomplete="off"` +
              ` value="${formatQtyInput(l.qty)}" data-act="qty" ${ids}>` +
              (unitOk ? `<button type="button" class="o_pro_ml_btn" data-act="max" ${ids} title="Ca\u0142y stan z tego miejsca">MAX</button>` : '') +
              '';

        return (
            `<div class="o_pro_dl_ln${noDest ? ' nodest' : ''}">` +
            `<div class="o_pro_dl_c pick">${pick}</div>` +
            (noDest ? '' : `<div class="o_pro_dl_c dest">${dest}</div>`) +
            `<div class="o_pro_dl_c qty">${qty}<span class="o_pro_dl_u">${mlEsc(unit)}</span></div>` +
            `<div class="o_pro_dl_c act">${ro ? '' : `<a href="#" class="o_pro_dl_del" data-act="del" ${ids} title="Usu\u0144 pozycj\u0119"><i class="fa fa-trash-o" aria-hidden="true"></i></a>`}</div>` +
            (panel
                ? `<div class="o_pro_dl_panel o_pro_dl_pm" data-act="palclose" ${ids}>${panel}</div>`
                : destPanel
                ? `<div class="o_pro_dl_panel o_pro_dl_pm" data-act="destclose" ${ids}>${destPanel}</div>`
                : '') +
            `</div>`
        );
    }

    function dlSumText(m) {
        return `${formatQty(mlSum(m))} / ${formatQty(m.demand)} ${mlEsc(m.unit)}`;
    }

    function dlBodyHtml(m) {
        const ro = mlReadOnly();
        const qs = mlEnsureQuants(m.productId);
        let h = '<div class="o_pro_dl_bd">';
        const showDest = m.lines.some((l) => !isNaw(l.dest));
        if (m.lines.length) {
            h +=
                `<div class="o_pro_dl_ln o_pro_dl_hd${showDest ? '' : ' nodest'}">` +
                `<div>Skompletuj z</div>${showDest ? '<div>Przechowuj w</div>' : ''}<div>Ilo\u015b\u0107</div><div></div></div>`;
        }
        m.lines.forEach((l) => {
            h += dlLineHtml(m, l, qs, ro, showDest);
        });
        if (!m.lines.length) h += '<div class="o_pro_ml_mut o_pro_dl_none">Brak pozycji.</div>';
        const canAdd = !ro && ml.info.state !== 'draft';
        const picking = canAdd && ml.picker === m.id;
        if (picking) h += `<div class="o_pro_dl_panel o_pro_dl_pm" data-act="pkclose" data-mv="${m.id}">${mlAddModalHtml(m, qs)}</div>`;
        h +=
            `<div class="o_pro_dl_ft">` +
            (canAdd
                ? `<button type="button" class="o_pro_ml_add o_pro_dl_add" data-act="add" data-mv="${m.id}">+ Dodaj pozycj\u0119</button>`
                : '<span></span>') +
            `<span class="o_pro_dl_sum" data-mv="${m.id}" data-s="${dlState(m)}">${dlSumText(m)}</span></div>`;
        return h + '</div>';
    }

    // szybka aktualizacja (bez przerysowania, \u017ceby nie gubi\u0107 fokusu w polu ilo\u015bci)
    function dlUpdate(m) {
        const host = document.querySelector(DL_HOST_SEL + '.o_pro_dl_on');
        if (!host || !ml) return;
        const row = host.querySelector(`tr.o_data_row[data-pro-mv="${m.id}"]`);
        if (row) dlDecorate(row, m);
        const s = host.querySelector(`.o_pro_dl_sum[data-mv="${m.id}"]`);
        if (s) {
            const t = dlSumText(m);
            if (s.innerHTML !== t) s.innerHTML = t;
            dlSetAttr(s, 'data-s', dlState(m));
        }
        renderMoveTotals();
    }

    // formularz ma niezapisane zmiany (przycisk Zapisz w Odoo jest ukryty klas\u0105 invisible, a nie display:none)
    function dlFormDirty() {
        const b = document.querySelector('.o_form_view .o_form_button_save');
        return !!(b && !b.closest('.invisible, .d-none') && getComputedStyle(b).visibility !== 'hidden' && !b.disabled);
    }

    function dlNativeSig(table) {
        const cur = document.querySelector('.o_form_view.o_action .o_statusbar_status .o_arrow_button_current');
        let s = `${cur ? cur.getAttribute('data-value') : ''}`;
        // zapis formularza (nowy surowiec dostaje id dopiero po zapisie, a tekst wiersza si\u0119 wtedy nie zmienia)
        s += dlFormDirty() ? '|dirty' : '|clean';
        table.querySelectorAll('tbody > tr.o_data_row').forEach((r) => {
            s += `|${r.getAttribute('data-id') || ''}`;
            const t = (n) => {
                const td = r.querySelector(`td[name="${n}"]`);
                return td ? td.textContent.replace(/\s+/g, '') : '';
            };
            s += `|${t('product_uom_qty')}:${t('quantity')}`; // bez prognozy dost\u0119pno\u015bci - Odoo dopisuje j\u0105 z op\u00f3\u017anieniem
        });
        return s;
    }

    // czy natywne wiersze to dok\u0142adnie te same surowce, co w pobranych danych (przypisanie wiersz -> ruch jest wtedy pewne)
    function dlRowsMatch(table) {
        const dom = [];
        table.querySelectorAll('tbody > tr.o_data_row').forEach((row) => {
            const a = row.querySelector('td[name="product_id"] a[href*="/product.product/"]');
            const mt = a && a.getAttribute('href').match(/product\.product\/(\d+)/);
            if (mt) dom.push(+mt[1]);
        });
        const db = ml.moves.map((m) => m.productId);
        if (dom.length !== db.length) return false;
        dom.sort((x, y) => x - y);
        db.sort((x, y) => x - y);
        return dom.every((v, i) => v === db[i]);
    }

    function dlCleanup(table) {
        table.querySelectorAll('tbody > tr.o_pro_dl_sub').forEach((r) => r.remove());
    }

    // Tabela ruch\u00f3w jest niewidoczna (miejsce zostaje zaj\u0119te), dop\u00f3ki nie wczytaj\u0105 si\u0119 dane z bazy i nie pojawi\u0105 si\u0119
    // natywne przyciski "Szczeg\u00f3\u0142y" - dzi\u0119ki temu tabela pokazuje si\u0119 od razu w pe\u0142ni funkcjonalna.
    // Zabezpieczenie: po DL_WAIT_MS tabela pokazuje si\u0119 mimo wszystko.
    const DL_WAIT_MS = 1500;
    const DL_BTN_GRACE_MS = 700; // transfery bez przycisk\u00f3w "Szczeg\u00f3\u0142y" (np. wersje robocze) - tyle czekamy po wczytaniu danych
    let dlWaitKey = '';
    let dlWaitSince = 0;
    function dlWaiting() {
        const key = dlPickingName() || location.pathname;
        if (dlWaitKey !== key) {
            dlWaitKey = key;
            dlWaitSince = Date.now();
            setTimeout(scanDesktopLines, DL_BTN_GRACE_MS + 100);
            setTimeout(scanDesktopLines, DL_WAIT_MS + 50);
        }
        return Date.now() - dlWaitSince < DL_WAIT_MS;
    }
    function dlSetWait(host, wait) {
        if (host.classList.contains('o_pro_dl_wait') !== wait) host.classList.toggle('o_pro_dl_wait', wait);
    }
    // gotowo\u015b\u0107 tabeli: dane wczytane, natywne wiersze doczytane (Odoo renderuje je z op\u00f3\u017anieniem), przyciski "Szczeg\u00f3\u0142y"
    // s\u0105 na miejscu, a pod ka\u017cdym wierszem surowca jest ju\u017c nasz wiersz z pozycjami
    function dlTableReady(table, on) {
        if (!(ml.loaded || ml.failedAt)) return false;
        const since = Date.now() - (ml.loadedAt || ml.failedAt);
        const rows = table.querySelectorAll('tbody > tr.o_data_row');
        if (ml.loaded && ml.moves.length && rows.length < ml.moves.length) return false;
        if (ml.loaded && isNaw(ml.info.srcName) && since <= DL_WAIT_MS) {
            // transfer z nawa\u017calni: czekamy na stany (kolumna "Stan" przy popycie 0), \u017ceby warto\u015b\u0107 nie pojawia\u0142a si\u0119 z op\u00f3\u017anieniem
            const pend = ml.moves.some((m) => {
                const qs = ml.quants.get(m.productId);
                return !(m.demand > 1e-9) && !(qs && (qs.list || qs.failed));
            });
            if (pend) return false;
        }
        if (!rows.length) return since > DL_BTN_GRACE_MS;
        if (!table.querySelector('tbody td.o_list_button button[name="action_show_details"]') && since <= DL_BTN_GRACE_MS) return false;
        if (on) {
            const need = table.querySelectorAll('tbody > tr.o_data_row:not(.o_pro_dl_new)').length;
            if (table.querySelectorAll('tbody > tr.o_pro_dl_sub').length < need) return false;
        }
        return true;
    }

    function scanDesktopLines() {
        const host = document.querySelector(DL_HOST_SEL);
        if (!host) return;
        if (host.querySelector(':scope > .o_kanban_view.o_kanban_mobile')) return; // telefon: mobilna lista
        const table = host.querySelector('table.o_list_table');
        if (!table) return;
        const pickingId = getPickingId();
        if (!pickingId) {
            // wej\u015bcie z listy: adres nie ma jeszcze id, a formularz ju\u017c jest - nak\u0142adamy zapami\u0119tany wygl\u0105d po nazwie transferu
            const nid = dlPreIdByName();
            const pre = !!(nid && dlPreApply(table, nid));
            if (host.classList.contains('o_pro_dl_on') !== pre) host.classList.toggle('o_pro_dl_on', pre);
            dlSetWait(host, dlWaiting());
            return;
        }

        mlUse(pickingId);
        mlMaybeLoad(pickingId, dlNativeSig(table));

        const on = ml.loaded && ml.info.code !== 'incoming' && ml.moves.length > 0;
        // przed pobraniem danych nak\u0142adamy zapami\u0119tany wygl\u0105d (je\u015bli ten transfer by\u0142 ju\u017c otwierany)
        const pre = !on && !ml.loaded && dlPreApply(table, pickingId);
        const show = on || pre;
        if (host.classList.contains('o_pro_dl_on') !== show) host.classList.toggle('o_pro_dl_on', show);
        if (!on) {
            if (!pre) dlCleanup(table);
            dlSetWait(host, !dlTableReady(table, false) && dlWaiting());
            return;
        }
        dlBind(host);

        const oldAll = table.querySelector('thead .o_pro_dl_all');
        if (oldAll) oldAll.remove();

        // przypisanie wierszy do ruch\u00f3w: produkt + kolejne wyst\u0105pienie (ten sam surowiec mo\u017ce by\u0107 w kilku ruchach)
        const byProd = new Map();
        ml.moves.forEach((m) => {
            if (!byProd.has(m.productId)) byProd.set(m.productId, []);
            byProd.get(m.productId).push(m);
        });
        const seen = new Map();
        // Przypisanie wiersz -> ruch (data-id wiersza Odoo -> id ruchu w bazie). Odbudowujemy je tylko, gdy dane s\u0105 \u015bwie\u017ce
        // i formularz zapisany; przy niezapisanych zmianach (nowy / usuni\u0119ty wiersz) numer wyst\u0105pienia by\u0142by fa\u0142szywy
        // i nowy surowiec dostawa\u0142 dane starego (st\u0105d "wpisuje si\u0119 ilo\u015b\u0107 z poprzedniego").
        if (!ml.dlMap) ml.dlMap = new Map();
        const dirty = dlFormDirty();
        // dane z poprzedniej wizyty / w trakcie od\u015bwie\u017cania te\u017c nadaj\u0105 si\u0119 do przypisania wierszy, o ile surowce si\u0119 zgadzaj\u0105 -
        // inaczej wiersze wygl\u0105da\u0142yby na nowe (bez przycisku "Szczeg\u00f3\u0142y" i pozycji) do czasu kolejnego pobrania
        const fresh = ml.loaded && dlRowsMatch(table);
        const rebuild = fresh && !dirty;
        if (rebuild) {
            ml.dlMap.clear();
            dlPreReset(pickingId);
        }
        const tbody = table.querySelector('tbody');
        const keep = new Set();
        const active = document.activeElement;
        let unsaved = 0;
        tbody.querySelectorAll(':scope > tr.o_data_row').forEach((row) => {
            const a = row.querySelector('td[name="product_id"] a[href*="/product.product/"]');
            const mt = a && a.getAttribute('href').match(/product\.product\/(\d+)/);
            if (!mt) return;
            const pid = +mt[1];
            const k = seen.get(pid) || 0;
            seen.set(pid, k + 1);
            row.dataset.proKey = `${pid}:${k}`;
            const dp = row.getAttribute('data-id') || '';
            let m = null;
            if (rebuild) {
                m = (byProd.get(pid) || [])[k] || null;
                if (m && dp) ml.dlMap.set(dp, m.id);
            } else {
                const mid = ml.dlMap.get(dp);
                m = mid ? ml.moves.find((x) => x.id === mid && x.productId === pid) || null : null;
            }
            if (!m) {
                // nowy wiersz, kt\u00f3rego jeszcze nie ma w bazie: zostaje natywny (mo\u017cna zmieni\u0107 ilo\u015b\u0107)
                row.classList.add('o_pro_dl_new');
                unsaved++;
                return;
            }
            row.classList.remove('o_pro_dl_new');
            dlDecorate(row, m);

            let sub = row.nextElementSibling;
            if (!(sub && sub.classList.contains('o_pro_dl_sub') && sub.dataset.mv === String(m.id))) {
                if (sub && sub.classList.contains('o_pro_dl_sub')) sub.remove();
                sub = document.createElement('tr');
                sub.className = 'o_pro_dl_sub';
                sub.dataset.mv = String(m.id);
                const td = document.createElement('td');
                td.colSpan = row.children.length;
                sub.appendChild(td);
                row.after(sub);
            }
            keep.add(sub);
            const td = sub.firstElementChild;
            if (td.colSpan !== row.children.length) td.colSpan = row.children.length;
            const open = dlIsOpen(m.id);
            if (sub.hidden !== !open) sub.hidden = !open;
            if (!open) return;
            const stamp = `${ml.uid}:${ml.rev}`;
            if (sub.dataset.stamp === stamp) return;
            // u\u017cytkownik w\u0142a\u015bnie co\u015b wpisuje - przerysujemy po wyj\u015bciu z pola
            if (active && sub.contains(active) && /^(INPUT|SELECT|TEXTAREA)$/.test(active.tagName)) return;
            td.innerHTML = dlBodyHtml(m);
            sub.dataset.stamp = stamp;
        });
        tbody.querySelectorAll(':scope > tr.o_pro_dl_sub').forEach((r) => {
            if (!keep.has(r)) r.remove();
        });
        renderMoveTotals();
        if (unsaved) dlAutoSave(table, pickingId, unsaved);
        else dlSaveKey = '';
        dlSetWait(host, !dlTableReady(table, true) && dlWaiting());
    }

    // Nowy surowiec istnieje dopiero po zapisie formularza - zapisujemy go sami, gdy u\u017cytkownik sko\u0144czy edycj\u0119 wiersza,
    // \u017ceby od razu pojawi\u0142y si\u0119 pozycje (Skompletuj z). Jedna pr\u00f3ba na zmian\u0119 liczby niezapisanych wierszy.
    let dlSaveKey = '';
    let dlSaveTimer = 0;
    function dlAutoSave(table, pickingId, unsaved) {
        const key = `${pickingId}:${unsaved}`;
        if (key === dlSaveKey || dlSaveTimer) return;
        dlSaveTimer = setTimeout(() => {
            dlSaveTimer = 0;
            const t = document.querySelector(DL_HOST_SEL + ' table.o_list_table');
            if (!t || t.querySelector('tr.o_selected_row')) return; // wiersz w edycji - spr\u00f3bujemy po jego opuszczeniu
            const btn = document.querySelector('.o_form_view .o_form_button_save');
            if (!btn || !dlFormDirty()) return;
            dlSaveKey = key;
            btn.click();
        }, 700);
    }

    // ---- zdarzenia (przechwytywane na kontenerze, \u017ceby Odoo nie wchodzi\u0142o w tryb edycji wiersza) ----
    function dlBind(host) {
        if (dlBound.has(host)) return;
        dlBound.add(host);
        host.addEventListener('click', dlOnClick, true);
        host.addEventListener('change', (ev) => dlOwn(ev) && mlOnChange(ev), true);
        host.addEventListener('input', (ev) => dlOwn(ev) && mlOnInput(ev), true);
        host.addEventListener('focusin', (ev) => dlOwn(ev) && mlOnFocusIn(ev), true);
        host.addEventListener('focusout', (ev) => dlOwn(ev) && setTimeout(scanDesktopLines, 150), true);
        ['mousedown', 'dblclick', 'keydown', 'keyup'].forEach((t) => host.addEventListener(t, dlOnGuard, true));
    }

    const dlOwn = (ev) =>
        !!(ml && ev.target && ev.target.closest && ev.currentTarget.classList.contains('o_pro_dl_on') &&
        ev.target.closest('.o_pro_dl_sub, .o_pro_dl_chk'));

    function dlOnGuard(ev) {
        if (!dlOwn(ev)) {
            // natywne kom\u00f3rki wiersza: blokujemy wej\u015bcie w edycj\u0119 (ilo\u015bci edytujemy w pozycjach)
            if (ev.type === 'mousedown' || ev.type === 'dblclick') dlBlockCell(ev);
            return;
        }
        ev.stopPropagation();
        if (ev.type === 'keydown' && ev.key === 'Escape' && (ml.palPicker || ml.picker || ml.destPicker)) {
            ev.preventDefault();
            ml.palPicker = ml.picker = ml.destPicker = null;
            mlBump(ml);
        }
        if (ev.type === 'keydown' && ev.key === 'Enter' && !ev.isComposing) {
            const t = ev.target;
            if (t.tagName === 'INPUT' && t.dataset.act === 'qty') {
                // Enter w ilo\u015bci: zatwierdza ilo\u015b\u0107, zaznacza surowiec jako skompletowany i zwija szczeg\u00f3\u0142y
                ev.preventDefault();
                const { m } = mlFind(t);
                // "Przechowuj w" nieustawione (czerwona ramka) -> Enter nic nie robi, tylko kr\u00f3tko mignie ramka
                if (m && m.lines.some((l) => l.dest !== undefined && !isNaw(l.dest) && (!l.dest || mlDestIsDefault(l)))) {
                    const sub = t.closest('.o_pro_dl_sub');
                    const bad = sub ? [...sub.querySelectorAll('.o_pro_dl_unset')] : [];
                    bad.forEach((b) => b.classList.add('o_pro_dl_flash'));
                    setTimeout(() => bad.forEach((b) => b.classList.remove('o_pro_dl_flash')), 700);
                    return;
                }
                t.blur(); // zdarzenie change zapisuje ilo\u015b\u0107 (przed zapisem znacznika, kolejka zapis\u00f3w trzyma kolejno\u015b\u0107)
                if (m) {
                    if (!m.picked && !mlReadOnly() && ml.info.state !== 'draft') mlTogglePicked(m, { checked: true });
                    if (dlIsOpen(m.id)) dlToggle(m.id);
                    else scanDesktopLines();
                }
            }
        }
    }

    function dlBlockCell(ev) {
        if (!ev.currentTarget.classList.contains('o_pro_dl_on')) return false;
        const t = ev.target;
        if (!t || !t.closest) return false;
        if (!t.closest('tr.o_data_row > td.o_data_cell')) return false;
        if (t.closest('a, button, input, label, textarea, .badge, .o_tag')) return false;
        // nowy, jeszcze niezapisany wiersz (brak ruchu w bazie) - natywna edycja (np. Ilo\u015b\u0107) zostaje
        const row = t.closest('tr.o_data_row');
        if (!row || !row.dataset.proMv) return false;
        ev.stopPropagation();
        return true;
    }

    function dlToggle(id) {
        dlOpenId = dlIsOpen(id) ? null : id;
        ml.picker = ml.palPicker = ml.destPicker = null;
        ml.rev++;
        scanDesktopLines();
        scanDialogLotsPanel(); // panel partii tylko przy rozwini\u0119tym surowcu - znika od razu po zwini\u0119ciu
    }

    function dlFocusQty(id) {
        setTimeout(() => {
            const el = document.querySelector(`.o_pro_dl_sub[data-mv="${id}"] input[data-act="qty"]`);
            if (el) el.focus();
        }, 30);
    }

    function dlOnClick(ev) {
        const host = ev.currentTarget;
        if (!ml || !host.classList.contains('o_pro_dl_on')) return;
        const t = ev.target;
        if (!t || !t.closest) return;

        const tg = t.closest('[data-act="dltoggle"]');
        if (tg) {
            ev.stopPropagation();
            ev.preventDefault();
            dlToggle(+tg.dataset.mv);
            return;
        }
        if (t.closest('.o_pro_dl_sub, .o_pro_dl_chk')) {
            ev.stopPropagation();
            const a = t.closest('[data-act]');
            const act = a && a.dataset.act;
            if (act === 'pkpick') {
                const { m } = mlFind(a);
                if (!m) return;
                const qs = ml.quants.get(m.productId);
                const quant = qs && qs.list && qs.list[+a.dataset.qi];
                ml.picker = null;
                const rem = Math.max(0, m.demand - mlSum(m));
                const v = quant ? Math.min(rem, quant.quantity) : rem;
                mlAdd(m, quant || null, Math.round(v * 1000) / 1000);
                mlBump(ml);
            } else {
                mlOnClick(ev);
            }
            return;
        }
        const row = t.closest('tr.o_data_row');
        const mvId = row && row.dataset.proMv ? +row.dataset.proMv : 0;
        // natywny przycisk "Szczeg\u00f3\u0142y" (z chevronem dorysowanym w CSS) rozwija pozycje zamiast otwiera\u0107 okno szczeg\u00f3\u0142\u00f3w
        if (mvId && t.closest('td.o_list_button button[name="action_show_details"]')) {
            ev.stopPropagation();
            ev.preventDefault();
            dlToggle(mvId);
            return;
        }
        if (mvId && t.closest('td.o_pro_dl_lcell')) {
            ev.stopPropagation();
            dlToggle(mvId);
            return;
        }
        if (mvId && t.closest('td.o_pro_dl_qcell')) {
            ev.stopPropagation();
            if (!dlIsOpen(mvId)) dlToggle(mvId);
            dlFocusQty(mvId);
            return;
        }
        dlBlockCell(ev);
    }

    // ---- "Przechowuj w": pole z podpowiedziami jak many2one w Odoo + okno "Wyszukaj wi\u0119cej\u2026" ----
    // Telefon i komputer: wpisujesz fragment -> lista podpowiedzi (szary pocz\u0105tek \u015bcie\u017cki, wyr\u00f3\u017cniony szukany fragment),
    // ostatnia pozycja "Wyszukaj wi\u0119cej\u2026" (albo lupa przy polu) otwiera okno z tabel\u0105 miejsc, wyszukiwark\u0105 i stronicowaniem.
    // Lista i okno s\u0105 doczepione do <body> (poza list\u0105 pozycji, kt\u00f3ra si\u0119 przerysowuje) i obs\u0142ugiwane zdarzeniami na window
    // w fazie przechwytywania - dzi\u0119ki temu dzia\u0142aj\u0105 tak samo w widoku mobilnym i w tabeli na komputerze.
    const DD_MENU_LIMIT = 8;
    const DD_PAGE = 80;
    const DD_USAGE = {
        supplier: 'Dostawca',
        view: 'Wirtualne',
        internal: 'Wewn\u0119trzne',
        customer: 'Klient',
        inventory: 'Straty inwentaryzacyjne',
        production: 'Produkcja',
        transit: 'Tranzyt',
    };
    const ddMenu = { el: null, input: null, rows: [], act: 0, seq: 0, timer: 0, q: '', loading: false, err: '' };
    let ddModal = null;

    function ddComboHtml(l, ids, unset) {
        const label = mlDestLabel(l.dest);
        return (
            `<div class="o_pro_dd">` +
            `<input type="text" class="o_pro_ml_in o_pro_dd_in${unset ? ' o_pro_dl_unset' : ''}" data-act="destcombo" ${ids}` +
            ` value="${mlEsc(label)}" data-cur="${mlEsc(label)}" placeholder="wybierz miejsce" autocomplete="off" autocapitalize="none"` +
            ` autocorrect="off" spellcheck="false" enterkeyhint="search" role="combobox" aria-autocomplete="list" aria-expanded="false">` +
            `<button type="button" class="o_pro_dd_lupa" data-act="destmore" ${ids} aria-label="Wyszukaj wi\u0119cej" title="Wyszukaj wi\u0119cej\u2026">` +
            `<i class="fa fa-search" aria-hidden="true"></i></button></div>`
        );
    }

    // wyr\u00f3\u017cnienie szukanych s\u0142\u00f3w (bez rozr\u00f3\u017cniania wielko\u015bci liter)
    function ddHl(str, terms) {
        str = String(str || '');
        const low = str.toLowerCase();
        const mark = new Array(str.length).fill(false);
        terms.forEach((t) => {
            if (!t) return;
            let i = low.indexOf(t);
            while (i >= 0) {
                for (let k = i; k < i + t.length; k++) mark[k] = true;
                i = low.indexOf(t, i + t.length);
            }
        });
        let out = '';
        let open = false;
        for (let k = 0; k < str.length; k++) {
            if (mark[k] && !open) { out += '<span class="o_pro_dd_hl">'; open = true; }
            else if (!mark[k] && open) { out += '</span>'; open = false; }
            out += mlEsc(str[k]);
        }
        return out + (open ? '</span>' : '');
    }

    // "WH/Zapasy/S/" (szare) + "S-3-3-3" (zwyk\u0142e), szukany fragment wyr\u00f3\u017cniony
    function ddNameHtml(name, q) {
        const terms = [].concat(...mlLocTerms(q).pos);
        const i = String(name).lastIndexOf('/');
        const pre = name.slice(0, i + 1);
        const last = name.slice(i + 1);
        return (pre ? `<span class="o_pro_dd_pre">${ddHl(pre, terms)}</span>` : '') + ddHl(last, terms);
    }

    // ---- lista podpowiedzi ----
    function ddCtx(input) {
        const { m, l } = mlFind(input);
        return { my: ml, m, l };
    }

    function ddClose(revert) {
        clearTimeout(ddMenu.timer);
        ddMenu.seq++;
        if (ddMenu.el) ddMenu.el.remove();
        const inp = ddMenu.input;
        if (inp) {
            inp.setAttribute('aria-expanded', 'false');
            if (revert && inp.isConnected && inp.dataset.cur != null) inp.value = inp.dataset.cur;
        }
        ddMenu.el = null;
        ddMenu.input = null;
        ddMenu.rows = [];
    }

    function ddPlace() {
        const inp = ddMenu.input;
        const el = ddMenu.el;
        if (!inp || !el) return;
        if (!inp.isConnected) { ddClose(); return; }
        const r = inp.getBoundingClientRect();
        const vv = window.visualViewport;
        const vTop = vv ? vv.offsetTop : 0;
        const vBottom = vTop + (vv ? vv.height : window.innerHeight);
        const below = vBottom - r.bottom - 8;
        const above = r.top - vTop - 8;
        const w = Math.min(Math.max(r.width, 300), window.innerWidth - 8);
        const left = Math.max(4, Math.min(r.left, window.innerWidth - w - 4));
        el.style.width = w + 'px';
        el.style.left = left + 'px';
        if (below >= 220 || below >= above) {
            el.style.top = r.bottom + 2 + 'px';
            el.style.bottom = 'auto';
            el.style.maxHeight = Math.max(120, below) + 'px';
        } else {
            el.style.top = 'auto';
            el.style.bottom = window.innerHeight - r.top + 2 + 'px';
            el.style.maxHeight = Math.max(120, above) + 'px';
        }
    }

    function ddMenuPaint() {
        const el = ddMenu.el;
        if (!el) return;
        const rows = ddMenu.rows;
        let h = '';
        rows.forEach((r, i) => {
            h += `<li class="o_pro_dd_it${i === ddMenu.act ? ' on' : ''}" role="option" data-i="${i}">${ddNameHtml(r[1], ddMenu.q)}</li>`;
        });
        if (ddMenu.loading && !rows.length) h += '<li class="o_pro_dd_nores">\u0141adowanie\u2026</li>';
        else if (ddMenu.err) h += `<li class="o_pro_dd_nores">B\u0142\u0105d: ${mlEsc(ddMenu.err)}</li>`;
        else if (!rows.length) h += '<li class="o_pro_dd_nores">Brak wynik\u00f3w</li>';
        h += `<li class="o_pro_dd_it o_pro_dd_moreit${ddMenu.act === rows.length ? ' on' : ''}" role="option" data-i="${rows.length}" data-more="1">Wyszukaj wi\u0119cej\u2026</li>`;
        el.innerHTML = h;
        ddPlace();
    }

    function ddMenuOpen(input) {
        if (ddMenu.input === input && ddMenu.el) return;
        ddClose();
        const el = document.createElement('ul');
        el.className = 'o_pro_dd_menu';
        el.setAttribute('role', 'listbox');
        // mousedown na li\u015bcie nie mo\u017ce zabra\u0107 fokusu polu (inaczej lista zniknie przed klikni\u0119ciem)
        el.addEventListener('mousedown', (ev) => ev.preventDefault());
        el.addEventListener('click', ddMenuClick);
        document.body.appendChild(el);
        ddMenu.el = el;
        ddMenu.input = input;
        ddMenu.rows = [];
        ddMenu.act = 0;
        ddMenu.q = '';
        input.setAttribute('aria-expanded', 'true');
    }

    function ddMenuClick(ev) {
        const it = ev.target.closest && ev.target.closest('.o_pro_dd_it');
        if (!it) return;
        ev.preventDefault();
        ev.stopPropagation();
        ddChoose(+it.dataset.i);
    }

    function ddChoose(i) {
        const input = ddMenu.input;
        if (!input) return;
        if (i >= ddMenu.rows.length) {
            ddOpenModal(input, ddTyped(input));
            return;
        }
        const r = ddMenu.rows[i];
        if (r) ddPick(input, r[0], r[1]);
    }

    // tekst wpisany przez u\u017cytkownika (pusty, gdy w polu jest tylko obecna warto\u015b\u0107)
    function ddTyped(input) {
        return input.value.trim() === String(input.dataset.cur || '').trim() ? '' : input.value.trim();
    }

    // zapytanie startowe po wej\u015bciu w pole: miejsca z tej samej ga\u0142\u0119zi co obecne
    function ddBaseQuery(l) {
        if (!l) return '';
        return mlDestIsDefault(l) || !l.dest ? String(l.dest || '') : mlDestBase(l);
    }

    function ddSearch(input, q, immediate) {
        if (ddMenu.input !== input) ddMenuOpen(input);
        clearTimeout(ddMenu.timer);
        const seq = ++ddMenu.seq;
        const my = ml;
        const run = async () => {
            ddMenu.q = q;
            const cached = mlDestCache.get(mlDestKey(q));
            if (cached) {
                ddMenu.rows = cached.slice(0, DD_MENU_LIMIT);
                ddMenu.err = '';
                ddMenu.loading = false;
                ddMenu.act = 0;
                ddMenuPaint();
                if (ddMenu.rows.length >= DD_MENU_LIMIT || cached.length < 30) return; // lista kompletna - bez zapytania
            } else {
                ddMenu.loading = true;
                ddMenuPaint();
            }
            try {
                const rows = await mlSearchLoc(q, DD_MENU_LIMIT);
                if (ml !== my || ddMenu.seq !== seq || ddMenu.input !== input) return;
                ddMenu.rows = rows;
                ddMenu.err = '';
            } catch (e) {
                if (ddMenu.seq !== seq || ddMenu.input !== input) return;
                console.warn('[Odoo Pro] "Przechowuj w": podpowiedzi nieudane', e);
                ddMenu.err = (e && e.message) || 'b\u0142\u0105d';
                ddMenu.rows = [];
            }
            ddMenu.loading = false;
            ddMenu.act = 0;
            ddMenuPaint();
        };
        if (immediate) run();
        else ddMenu.timer = setTimeout(run, 200);
    }

    // wyb\u00f3r miejsca (z listy podpowiedzi albo z okna)
    function ddPick(input, locId, name) {
        const mv = +(input && input.dataset.mv);
        const ln = +(input && input.dataset.ln);
        const my = ml;
        ddCloseModal();
        ddClose();
        if (input && input.isConnected) {
            input.value = mlDestLabel(name);
            input.dataset.cur = input.value;
            input.blur(); // fokus w polu wstrzymuje przerysowanie wiersza
        }
        const m = my && my.moves.find((x) => x.id === mv);
        const l = m && m.lines.find((x) => x.id === ln);
        if (!l || l.destId === locId) return;
        mlSetDest(m, l, { value: name }, locId);
    }

    // ---- okno "Wyszukaj wi\u0119cej\u2026" ----
    function ddCloseModal() {
        if (!ddModal) return;
        clearTimeout(ddModal.timer);
        ddModal.seq++;
        ddModal.el.remove();
        document.body.classList.remove('o_pro_dd_lock');
        ddModal = null;
    }

    function ddOpenModal(input, q) {
        ddClose();
        ddCloseModal();
        const st = {
            input,
            mv: +input.dataset.mv,
            ln: +input.dataset.ln,
            my: ml,
            q: q || '',
            page: 0,
            total: null,
            totalQ: null,
            rows: [],
            seq: 0,
            timer: 0,
            basic: false,
            el: null,
        };
        const { l } = ddCtx(input);
        st.curId = l ? l.destId : null;
        const ov = document.createElement('div');
        ov.className = 'o_pro_dd_ov';
        ov.innerHTML =
            `<div class="o_pro_dd_md" role="dialog" aria-modal="true" aria-label="Szukaj: Lokacja docelowa">` +
            `<div class="o_pro_dd_mh"><h4>Szukaj: Lokacja docelowa</h4>` +
            `<button type="button" class="o_pro_dd_x" data-dd="close" aria-label="Zamknij"><i class="fa fa-times" aria-hidden="true"></i></button></div>` +
            `<div class="o_pro_dd_mt"><div class="o_pro_dd_sw"><i class="fa fa-search" aria-hidden="true"></i>` +
            `<input type="search" class="o_pro_dd_si" placeholder="Szukaj\u2026 (-s\u0142owo wyklucza)" autocomplete="off" enterkeyhint="search" value="${mlEsc(st.q)}"></div>` +
            `<div class="o_pro_dd_pg"><span class="o_pro_dd_pgc"></span>` +
            `<button type="button" class="o_pro_dd_pb" data-dd="prev" aria-label="Wstecz"><i class="fa fa-chevron-left" aria-hidden="true"></i></button>` +
            `<button type="button" class="o_pro_dd_pb" data-dd="next" aria-label="Dalej"><i class="fa fa-chevron-right" aria-hidden="true"></i></button></div></div>` +
            `<div class="o_pro_dd_mb"><table class="o_pro_dd_tb"><thead><tr><th>Miejsce</th><th>Typ lokacji</th><th>Jest pusta</th><th>Kategoria przechowywania</th></tr></thead>` +
            `<tbody></tbody></table></div>` +
            `<div class="o_pro_dd_mf"><button type="button" class="o_pro_dd_cl" data-dd="close">Zamknij</button></div></div>`;
        st.el = ov;
        document.body.appendChild(ov);
        document.body.classList.add('o_pro_dd_lock');
        ddModal = st;
        ov.addEventListener('click', (ev) => {
            if (ev.target === ov) { ddCloseModal(); return; }
            const b = ev.target.closest && ev.target.closest('[data-dd]');
            if (b) {
                const a = b.dataset.dd;
                if (a === 'close') ddCloseModal();
                else if (a === 'prev' && st.page > 0) { st.page--; ddModalLoad(st); }
                else if (a === 'next' && (st.page + 1) * DD_PAGE < (st.total || 0)) { st.page++; ddModalLoad(st); }
                return;
            }
            const tr = ev.target.closest && ev.target.closest('tr[data-id]');
            if (tr) ddPick(st.input, +tr.dataset.id, tr.dataset.nm);
        });
        const si = ov.querySelector('.o_pro_dd_si');
        si.addEventListener('input', () => {
            clearTimeout(st.timer);
            st.timer = setTimeout(() => {
                st.q = si.value.trim();
                st.page = 0;
                ddModalLoad(st);
            }, 250);
        });
        si.addEventListener('keydown', (ev) => {
            if (ev.key !== 'Enter' || ev.isComposing) return;
            ev.preventDefault();
            ev.stopPropagation();
            clearTimeout(st.timer);
            const q = si.value.trim();
            if (q !== st.q) {
                st.q = q;
                st.page = 0;
                ddModalLoad(st).then(() => {
                    if (ddModal === st && st.rows.length === 1) ddPick(st.input, st.rows[0].id, st.rows[0].complete_name);
                });
            } else if (st.rows.length) {
                ddPick(st.input, st.rows[0].id, st.rows[0].complete_name);
            }
        });
        ddModalLoad(st);
        setTimeout(() => {
            if (ddModal === st) si.focus();
        }, 30);
    }

    async function ddModalLoad(st) {
        const seq = ++st.seq;
        const el = st.el;
        const tb = el.querySelector('tbody');
        const pgc = el.querySelector('.o_pro_dd_pgc');
        tb.classList.add('o_pro_dd_busy');
        try {
            const dom = mlLocDomain(st.q);
            const fields = st.basic ? ['complete_name', 'usage'] : ['complete_name', 'usage', 'is_empty', 'storage_category_id'];
            const needCount = st.total === null || st.totalQ !== st.q;
            const readP = mlWithTimeout(
                rpcSearchRead('stock.location', dom, fields, { limit: DD_PAGE, offset: st.page * DD_PAGE, order: 'complete_name' }),
                15000
            );
            const cntP = needCount ? mlWithTimeout(rpcCall('stock.location', 'search_count', [dom]), 15000) : Promise.resolve(st.total);
            cntP.catch(() => {});
            let rows;
            try {
                rows = await readP;
            } catch (e) {
                if (st.basic) throw e;
                st.basic = true; // brak p\u00f3l is_empty / storage_category_id w tej wersji - pokazujemy sam\u0105 nazw\u0119 i typ
                return ddModalLoad(st);
            }
            const total = await cntP;
            if (ddModal !== st || st.seq !== seq) return;
            st.rows = rows;
            st.total = total;
            st.totalQ = st.q;
            tb.innerHTML = rows.length
                ? rows
                      .map((r) => {
                          const usage = DD_USAGE[r.usage] || r.usage || '';
                          const cat = Array.isArray(r.storage_category_id) ? r.storage_category_id[1] : '';
                          const empty = r.is_empty ? ' checked' : '';
                          const sub = [usage, r.is_empty ? 'pusta' : ''].filter(Boolean).join(' \u00b7 ');
                          return (
                              `<tr data-id="${r.id}" data-nm="${mlEsc(r.complete_name)}"${r.id === st.curId ? ' class="on"' : ''}>` +
                              `<td class="c1">${ddNameHtml(r.complete_name, st.q)}<small class="o_pro_dd_sub">${mlEsc(sub)}</small></td>` +
                              `<td class="c2">${mlEsc(usage)}</td>` +
                              `<td class="c3">${st.basic ? '' : `<input type="checkbox" disabled${empty} aria-label="Jest pusta">`}</td>` +
                              `<td class="c4">${mlEsc(cat)}</td></tr>`
                          );
                      })
                      .join('')
                : '<tr class="o_pro_dd_empty"><td colspan="4">Brak wynik\u00f3w</td></tr>';
            const from = total ? st.page * DD_PAGE + 1 : 0;
            const to = Math.min(total, (st.page + 1) * DD_PAGE);
            pgc.textContent = total ? `${from}-${to} / ${total}` : '0';
            el.querySelector('[data-dd="prev"]').disabled = st.page === 0;
            el.querySelector('[data-dd="next"]').disabled = to >= total;
            const body = el.querySelector('.o_pro_dd_mb');
            if (body) body.scrollTop = 0;
        } catch (e) {
            if (ddModal !== st || st.seq !== seq) return;
            console.warn('[Odoo Pro] "Przechowuj w": okno wyszukiwania nieudane', e);
            tb.innerHTML = `<tr class="o_pro_dd_empty"><td colspan="4">Nie uda\u0142o si\u0119 pobra\u0107 listy (${mlEsc((e && e.message) || 'b\u0142\u0105d')}). Zamknij okno i spr\u00f3buj ponownie.</td></tr>`;
        }
        tb.classList.remove('o_pro_dd_busy');
    }

    // ---- zdarzenia (window, faza przechwytywania - przed obs\u0142ug\u0105 w li\u015bcie pozycji) ----
    const ddIsCombo = (t) => !!(t && t.matches && t.matches('input[data-act="destcombo"]'));

    window.addEventListener(
        'focusin',
        (ev) => {
            const t = ev.target;
            if (!ddIsCombo(t) || !ml) return;
            setTimeout(() => {
                if (t.isConnected && t === document.activeElement) t.select();
            }, 0);
            if (ddMenu.input === t && ddMenu.el) return;
            const { l } = ddCtx(t);
            ddSearch(t, ddBaseQuery(l), true);
        },
        true
    );

    window.addEventListener(
        'focusout',
        (ev) => {
            const t = ev.target;
            if (!ddIsCombo(t) || ddMenu.input !== t) return;
            setTimeout(() => {
                if (ddMenu.input !== t || document.activeElement === t) return;
                ddClose(!ddModal); // wpisany, niezatwierdzony tekst wraca do obecnego miejsca
            }, 120);
        },
        true
    );

    window.addEventListener(
        'input',
        (ev) => {
            const t = ev.target;
            if (!ddIsCombo(t) || !ml) return;
            ev.stopImmediatePropagation();
            ddSearch(t, t.value.trim(), false);
        },
        true
    );

    // lupa obok pola nie zabiera fokusu (lista podpowiedzi nie znika przed klikni\u0119ciem)
    window.addEventListener(
        'mousedown',
        (ev) => {
            if (ev.target && ev.target.closest && ev.target.closest('[data-act="destmore"]')) ev.preventDefault();
        },
        true
    );

    window.addEventListener(
        'click',
        (ev) => {
            const b = ev.target && ev.target.closest && ev.target.closest('[data-act="destmore"]');
            if (b && ml) {
                ev.preventDefault();
                ev.stopImmediatePropagation();
                const input = b.parentElement && b.parentElement.querySelector('input[data-act="destcombo"]');
                if (input) ddOpenModal(input, ddTyped(input));
                return;
            }
            // klik poza polem i list\u0105 zamyka podpowiedzi (np. dotkni\u0119cie t\u0142a na telefonie)
            if (ddMenu.el && !ddIsCombo(ev.target) && !(ev.target.closest && ev.target.closest('.o_pro_dd_menu'))) ddClose(true);
        },
        true
    );

    window.addEventListener(
        'keydown',
        (ev) => {
            if (ddModal && ev.key === 'Escape') {
                ev.preventDefault();
                ev.stopImmediatePropagation();
                ddCloseModal();
                return;
            }
            const t = ev.target;
            if (!ddIsCombo(t) || ev.isComposing) return;
            const k = ev.key;
            if (k === 'ArrowDown' || k === 'ArrowUp') {
                ev.preventDefault();
                ev.stopImmediatePropagation();
                if (!ddMenu.el || ddMenu.input !== t) {
                    const { l } = ddCtx(t);
                    ddSearch(t, ddTyped(t) || ddBaseQuery(l), true);
                    return;
                }
                const n = ddMenu.rows.length + 1;
                ddMenu.act = (ddMenu.act + (k === 'ArrowDown' ? 1 : n - 1)) % n;
                ddMenuPaint();
                const on = ddMenu.el.querySelector('.o_pro_dd_it.on');
                if (on && on.scrollIntoView) on.scrollIntoView({ block: 'nearest' });
            } else if (k === 'Enter') {
                ev.preventDefault();
                ev.stopImmediatePropagation();
                if (!ddMenu.el || ddMenu.input !== t) {
                    const { l } = ddCtx(t);
                    ddSearch(t, ddTyped(t) || ddBaseQuery(l), true);
                    return;
                }
                if (ddMenu.loading) return;
                ddChoose(ddMenu.act);
            } else if (k === 'Escape') {
                if (!ddMenu.el) return;
                ev.preventDefault();
                ev.stopImmediatePropagation();
                ddClose(true);
                t.select();
            } else if (k === 'Tab') {
                ddClose(true);
            }
        },
        true
    );

    // lista podpowiedzi \u015bledzi pole przy przewijaniu i zmianie rozmiaru (na telefonie tak\u017ce po pokazaniu klawiatury)
    window.addEventListener('scroll', () => ddMenu.el && ddPlace(), true);
    window.addEventListener('resize', () => ddMenu.el && ddPlace());
    if (window.visualViewport) {
        window.visualViewport.addEventListener('resize', () => ddMenu.el && ddPlace());
        window.visualViewport.addEventListener('scroll', () => ddMenu.el && ddPlace());
    }

    // ---- Lista "Szczegolowe operacje": Akcje -> "Wyczysc paczke docelowa" (dla zaznaczonych wierszy) ----
    // Zdejmuje paczke docelowa (stock.move.line.result_package_id = false) z zaznaczonych pozycji,
    // bez kasowania samej paczki. Wiersze w DOM nie maja ID rekordu, wiec dopasowujemy je do
    // pozycji transferu po produkcie, ilosci i (w razie potrzeby) partii z kolumny "Skompletuj z".

    function scanClearPackage() {
        const list = document.querySelector('.o_list_view.o_action');
        if (!list || !list.querySelector('th[data-name="result_package_id"]')) return;
        if (!list.querySelector('.o_selection_box')) return;
        document.querySelectorAll('.o-dropdown--menu').forEach((menu) => {
            if (menu.querySelector('.o_pro_clear_pkg_item')) return;
            if (!/Duplikuj|Usu\u0144/.test(menu.textContent)) return;
            const item = document.createElement('span');
            item.className = 'o-dropdown-item dropdown-item o-navigable o_menu_item o_pro_clear_pkg_item';
            item.setAttribute('role', 'menuitem');
            item.tabIndex = 0;
            item.textContent = 'Wyczy\u015b\u0107 paczk\u0119 docelow\u0105';
            menu.appendChild(item);
        });
    }

    // Na liscie "Szczegolowe operacje" URL konczy sie na action-NNN, a nie na ID transferu,
    // wiec getPickingId() zwraca tam null. ID bierzemy z URL (ostatni segment liczbowy)
    // oraz z przycisku powrotu w okruszkach (href .../ID), a nazwe transferu z jego tekstu.
    function clearPkgCandidateIds() {
        const out = [];
        const segs = location.pathname.split('/').filter(Boolean);
        for (let i = segs.length - 1; i >= 0; i--) {
            if (/^\d+$/.test(segs[i])) {
                out.push(parseInt(segs[i], 10));
                break;
            }
        }
        const back = document.querySelector('.o_back_button a');
        if (back) {
            const m = (back.getAttribute('href') || '').match(/\/(\d+)\/?$/);
            if (m) {
                const id = parseInt(m[1], 10);
                if (!out.includes(id)) out.push(id);
            }
        }
        return out;
    }

    async function clearPkgResolvePicking() {
        const back = document.querySelector('.o_back_button a');
        const backName = back ? back.textContent.trim() : '';
        const ids = clearPkgCandidateIds();
        if (ids.length) {
            const found = await rpcSearchRead('stock.picking', [['id', 'in', ids]], ['name', 'state']);
            if (found.length) {
                // preferujemy transfer, ktorego nazwa zgadza sie z okruszkiem; w razie braku - kolejnosc kandydatow
                const byName = backName && found.find((p) => p.name === backName);
                if (byName) return byName;
                for (const id of ids) {
                    const hit = found.find((p) => p.id === id);
                    if (hit) return hit;
                }
            }
        }
        if (backName) {
            const [p] = await rpcSearchRead('stock.picking', [['name', '=', backName]], ['name', 'state']);
            if (p) return p;
        }
        return null;
    }

    function clearPkgNum(s) {
        return parseFloat(String(s || '').replace(/\s/g, '').replace(',', '.'));
    }

    function clearPkgSelectedRows() {
        const list = document.querySelector('.o_list_view.o_action');
        if (!list) return [];
        return Array.from(list.querySelectorAll('tbody tr.o_data_row'))
            .filter((r) => {
                const cb = r.querySelector('.o_list_record_selector input[type="checkbox"]');
                return (cb && cb.checked) || r.classList.contains('o_data_row_selected');
            })
            .map((r) => {
                const cell = (n) => {
                    const td = r.querySelector(`td[name="${n}"]`);
                    return td ? td.textContent.trim().replace(/\s+/g, ' ') : '';
                };
                const pkgTd = r.querySelector('td[name="result_package_id"]');
                return {
                    product: cell('product_id'),
                    qty: clearPkgNum(cell('quantity')),
                    quant: cell('quant_id'),
                    hasPkg: !!(pkgTd && pkgTd.textContent.trim()),
                };
            });
    }

    // pozycje z podanych ID, ktore nadal maja paczke docelowa
    async function clearPkgStill(ids) {
        const dom = [['id', 'in', ids], ['result_package_id', '!=', false]];
        try {
            return await rpcSearchRead('stock.move.line', dom, [
                'result_package_id',
                'package_id',
                'package_level_id',
            ]);
        } catch (e) {
            // brak pola package_level_id w tej wersji Odoo
            return await rpcSearchRead('stock.move.line', dom, ['result_package_id', 'package_id']);
        }
    }

    async function clearSelectedPackages(item) {
        if (item.classList.contains('o_pro_busy')) return;
        const rows = clearPkgSelectedRows();
        console.info('[Odoo Pro] czyszczenie paczki docelowej - zaznaczone wiersze:', rows);
        if (!rows.length) {
            window.alert('Zaznacz pozycje, z kt\u00f3rych chcesz zdj\u0105\u0107 paczk\u0119 docelow\u0105.');
            return;
        }
        item.classList.add('o_pro_busy');
        try {
            const picking = await clearPkgResolvePicking();
            if (!picking) {
                window.alert(
                    'Nie uda\u0142o si\u0119 ustali\u0107 transferu dla tej listy. ' +
                        'Wejd\u017a w "Szczeg\u00f3\u0142owe operacje" z poziomu transferu.'
                );
                return;
            }
            const pickingId = picking.id;
            if (picking.state === 'done' || picking.state === 'cancel') {
                window.alert('Ten transfer jest ju\u017c zamkni\u0119ty - nie mo\u017cna zmieni\u0107 paczek.');
                return;
            }
            const lines = await rpcSearchRead(
                'stock.move.line',
                [['picking_id', '=', pickingId], ['result_package_id', '!=', false]],
                ['product_id', 'quantity', 'lot_id', 'lot_name']
            );

            const used = new Set();
            const ids = [];
            let unmatched = 0;
            rows.forEach((row) => {
                if (!row.hasPkg) return; // wiersz bez paczki - nic do zrobienia
                const normName = (s) => String(s || '').replace(/\s+/g, ' ').trim();
                const codeOf = (s) => {
                    const m = /^\[([^\]]+)\]/.exec(normName(s));
                    return m ? m[1] : '';
                };
                const rowCode = codeOf(row.product);
                let cands = lines.filter(
                    (l) =>
                        !used.has(l.id) &&
                        l.product_id &&
                        (normName(l.product_id[1]) === row.product ||
                            (rowCode && codeOf(l.product_id[1]) === rowCode)) &&
                        Math.abs((l.quantity || 0) - row.qty) < 0.005
                );
                if (cands.length > 1) {
                    const byLot = cands.filter((l) => {
                        const lot = (l.lot_id && l.lot_id[1]) || l.lot_name || '';
                        return lot && row.quant.includes(lot);
                    });
                    if (byLot.length) cands = byLot;
                }
                if (!cands.length) {
                    unmatched++;
                    return;
                }
                used.add(cands[0].id);
                ids.push(cands[0].id);
            });

            if (!ids.length) {
                window.alert(
                    unmatched
                        ? 'Nie uda\u0142o si\u0119 dopasowa\u0107 zaznaczonych pozycji do danych w bazie.'
                        : 'Zaznaczone pozycje nie maj\u0105 ustawionej paczki docelowej.'
                );
                return;
            }
            const ok = window.confirm(
                `Wyczy\u015bci\u0107 "Paczka docelowa" w ${ids.length} zaznaczonych poz. (${picking.name})?` +
                    (unmatched ? `\n\nPomini\u0119to (bez dopasowania): ${unmatched}.` : '') +
                    '\n\nSame paczki zostan\u0105 nietkni\u0119te. Strona si\u0119 od\u015bwie\u017cy.'
            );
            if (!ok) return;

            await rpcWrite('stock.move.line', ids, { result_package_id: false });

            // sprawdzamy, czy baza naprawde zapisala zmiane (Odoo moze ja cofnac, np. przy przenoszeniu calej paczki)
            let still = await clearPkgStill(ids);
            let note = '';
            if (still.length) {
                // druga proba: odpinamy tez "poziom paczki" (jesli to pole istnieje w tej wersji Odoo)
                try {
                    await rpcWrite('stock.move.line', still.map((l) => l.id), {
                        package_level_id: false,
                        result_package_id: false,
                    });
                    note = ' (druga pr\u00f3ba z odpi\u0119ciem poziomu paczki)';
                } catch (e2) {
                    console.warn('[Odoo Pro] druga proba nieudana', e2);
                }
                still = await clearPkgStill(ids);
            }
            pickFromCache.version++;
            pickFromCache.fetchedAt = 0;
            if (still.length) {
                const sample = still
                    .slice(0, 3)
                    .map(
                        (l) =>
                            `id ${l.id}: paczka docelowa=${l.result_package_id ? l.result_package_id[1] : '-'}, ` +
                            `paczka \u017ar\u00f3d\u0142owa=${l.package_id ? l.package_id[1] : '-'}, ` +
                            `poziom paczki=${l.package_level_id ? l.package_level_id[1] || l.package_level_id[0] : '-'}`
                    )
                    .join('\n');
                console.warn('[Odoo Pro] paczka nadal ustawiona', still);
                window.alert(
                    `Zapis przeszed\u0142, ale Odoo nadal ma paczk\u0119 docelow\u0105 w ${still.length} z ${ids.length} poz.${note}\n\n` +
                        sample +
                        '\n\nPrzepisz mi ten komunikat - strona nie zostanie od\u015bwie\u017cona.'
                );
                return;
            }
            window.alert(`Wyczyszczono paczk\u0119 docelow\u0105 w ${ids.length} poz.${note}`);
            location.reload();
        } catch (e) {
            console.warn('[Odoo Pro] czyszczenie paczki docelowej nieudane', e);
            window.alert(`Nie uda\u0142o si\u0119 wyczy\u015bci\u0107 paczki: ${e.message || e}`);
        } finally {
            item.classList.remove('o_pro_busy');
        }
    }

    document.addEventListener(
        'click',
        (ev) => {
            const item = ev.target.closest && ev.target.closest('.o_pro_clear_pkg_item');
            if (!item) return;
            ev.preventDefault();
            ev.stopPropagation();
            ev.stopImmediatePropagation();
            // zamknij menu Akcje
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            clearSelectedPackages(item);
        },
        true
    );

    // ---- Magazyn fizyczny (stock.quant): Akcje -> "Zwolnij z kwarantanny" (dla zaznaczonych wierszy) ----
    // WH/Zapasy (k)/S (k)/S-4-7-4 (kwarantanna)  ->  WH/Zapasy/S/S-4-7-4
    // Dla zaznaczonych stanow robimy jeden wewnetrzny transfer (miejsce zrodlowe i docelowe per pozycja,
    // partia i opakowanie zachowane) i od razu go zatwierdzamy. Bez okienka z potwierdzeniem.
    // Wiersze w DOM nie maja ID rekordu, wiec stany dopasowujemy po miejscu, produkcie, partii (i ilosci).
    let rqBusy = false;
    const RQ_SRC_RE = /^(.+)\/Zapasy \(k\)\/S \(k\)\/S-(.+) \(kwarantanna\)$/;

    function scanReleaseQuarantine() {
        const list = document.querySelector('.o_list_view.o_inventory_report_list_view');
        if (!list || !list.querySelector('th[data-name="location_id"]') || !list.querySelector('th[data-name="inventory_quantity"]')) return;
        if (!list.querySelector('.o_selection_box')) return;
        document.querySelectorAll('.o-dropdown--menu').forEach((menu) => {
            if (menu.querySelector('.o_pro_rq_item')) return;
            if (!/Duplikuj/.test(menu.textContent) || !/Przenie\u015b/.test(menu.textContent)) return;
            const item = document.createElement('span');
            item.className = 'o-dropdown-item dropdown-item o-navigable o_menu_item o_pro_rq_item';
            item.setAttribute('role', 'menuitem');
            item.tabIndex = 0;
            item.textContent = 'Zwolnij z kwarantanny';
            menu.appendChild(item);
        });
    }

    function rqNum(s) {
        return parseFloat(String(s || '').replace(/\s/g, '').replace(',', '.'));
    }

    function rqSelectedRows() {
        const list = document.querySelector('.o_list_view.o_inventory_report_list_view');
        if (!list) return [];
        return Array.from(list.querySelectorAll('tbody tr.o_data_row'))
            .filter((r) => {
                const cb = r.querySelector('.o_list_record_selector input[type="checkbox"]');
                return (cb && cb.checked) || r.classList.contains('o_data_row_selected');
            })
            .map((r) => {
                const cell = (n) => {
                    const td = r.querySelector(`td[name="${n}"]`);
                    return td ? td.textContent.trim().replace(/\s+/g, ' ') : '';
                };
                const prod = cell('product_id');
                const m = /^\[([^\]]+)\]\s*(.*)$/.exec(prod);
                return {
                    // widok Kwarantanna skraca miejsce do "S-4-7-4 (k)"; pelna nazwa jest w data-pro-full-loc / title
                    loc: (() => {
                        const td = r.querySelector('td[name="location_id"]');
                        return (td && (td.dataset.proFullLoc || td.title || '').trim()) || cell('location_id');
                    })(),
                    code: m ? m[1] : '',
                    pname: m ? m[2] : prod,
                    lot: cell('lot_id'),
                    pkg: cell('package_id'),
                    qty: rqNum(cell('quantity')),
                };
            });
    }

    async function rqFindQuant(row, used) {
        const dom = [['location_id.complete_name', '=', row.loc], ['quantity', '>', 0]];
        dom.push(row.lot ? ['lot_id.name', '=', row.lot] : ['lot_id', '=', false]);
        if (row.code) dom.push(['product_id.default_code', '=', row.code]);
        else dom.push(['product_id.name', '=', row.pname]);
        const fields = ['product_id', 'lot_id', 'package_id', 'owner_id', 'quantity', 'location_id', 'product_uom_id'];
        let cands = (await rpcSearchRead('stock.quant', dom, fields)).filter((q) => !used.has(q.id));
        if (cands.length > 1 && row.pkg) {
            const byPkg = cands.filter((q) => q.package_id && q.package_id[1] === row.pkg);
            if (byPkg.length) cands = byPkg;
        }
        if (cands.length > 1 && row.qty >= 0) {
            const byQty = cands.filter((q) => Math.abs(q.quantity - row.qty) < 0.005);
            if (byQty.length) cands = byQty;
        }
        return cands.length === 1 ? cands[0] : cands.length ? 'ambiguous' : null;
    }

    async function releaseFromQuarantine(item) {
        if (rqBusy) return;
        const rows = rqSelectedRows();
        if (!rows.length) {
            window.alert('Zaznacz pozycje, kt\u00f3re chcesz zwolni\u0107 z kwarantanny.');
            return;
        }
        rqBusy = true;
        item.classList.add('o_pro_busy');
        let pickingId = 0;
        try {
            const errs = [];
            // 0) skrocone miejsce "S-4-7-4 (k)" (bez pelnej nazwy w DOM) -> pelna nazwa z bazy
            for (const r of rows) {
                const sm = /^(S-.+?)\s*\(k\)$/.exec(r.loc);
                if (!sm) continue;
                const found = await rpcSearchRead('stock.location', [['complete_name', 'ilike', `/S-${sm[1].slice(2)} (kwarantanna)`], ['usage', '=', 'internal']], ['complete_name']);
                if (found.length === 1) r.loc = found[0].complete_name;
            }
            // 1) miejsca docelowe: tylko pozycje z kwarantanny
            const dstNames = new Map();
            rows.forEach((r, i) => {
                const m = RQ_SRC_RE.exec(r.loc);
                if (!m) errs.push(`Poz. ${i + 1} (${r.code || r.pname}, ${r.lot || 'bez partii'}): miejsce "${r.loc}" nie jest kwarantann\u0105`);
                else r.dstName = `${m[1]}/Zapasy/S/S-${m[2]}`;
            });
            if (errs.length) throw new Error('Nic nie przeniesiono:\n' + errs.join('\n'));
            const dstNameList = [...new Set(rows.map((r) => r.dstName))];
            const dsts = await rpcSearchRead('stock.location', [['complete_name', 'in', dstNameList], ['usage', '=', 'internal']], ['complete_name']);
            dsts.forEach((l) => dstNames.set(l.complete_name, l.id));
            dstNameList.forEach((n) => {
                if (!dstNames.has(n)) errs.push(`Nie znaleziono miejsca docelowego ${n}`);
            });
            if (errs.length) throw new Error('Nic nie przeniesiono:\n' + errs.join('\n'));

            // 2) stany magazynowe
            const used = new Set();
            const quants = [];
            for (const r of rows) {
                const q = await rqFindQuant(r, used);
                if (q === 'ambiguous') errs.push(`${r.code || r.pname}, ${r.lot || 'bez partii'}, ${r.loc}: niejednoznaczny stan`);
                else if (!q) errs.push(`${r.code || r.pname}, ${r.lot || 'bez partii'}, ${r.loc}: nie znaleziono stanu w bazie`);
                else {
                    used.add(q.id);
                    quants.push({ q, dstId: dstNames.get(r.dstName) });
                }
            }
            if (errs.length) throw new Error('Nic nie przeniesiono:\n' + errs.join('\n'));

            // 3) wewnetrzny transfer z liniami (partia/opakowanie zachowane), od razu zatwierdzony
            const prefix = rows[0].loc.split('/')[0];
            let types = await rpcSearchRead('stock.picking.type', [['code', '=', 'internal'], ['warehouse_id.code', '=', prefix]], ['id'], { limit: 1 });
            if (!types.length) types = await rpcSearchRead('stock.picking.type', [['code', '=', 'internal']], ['id'], { limit: 1 });
            if (!types.length) throw new Error('Nie znaleziono typu operacji "Przesuni\u0119cie wewn\u0119trzne"');
            const moves = quants.map(({ q, dstId }) => {
                const line = {
                    product_id: q.product_id[0],
                    product_uom_id: q.product_uom_id[0],
                    location_id: q.location_id[0],
                    location_dest_id: dstId,
                    quantity: q.quantity,
                    picked: true,
                };
                if (q.lot_id) line.lot_id = q.lot_id[0];
                if (q.package_id) {
                    line.package_id = q.package_id[0];
                    line.result_package_id = q.package_id[0];
                }
                if (q.owner_id) line.owner_id = q.owner_id[0];
                return [
                    0,
                    0,
                    {
                        product_id: q.product_id[0],
                        product_uom: q.product_uom_id[0],
                        product_uom_qty: q.quantity,
                        location_id: q.location_id[0],
                        location_dest_id: dstId,
                        origin: 'Zwolnienie z kwarantanny',
                        move_line_ids: [[0, 0, line]],
                    },
                ];
            });
            const created = await rpcCall('stock.picking', 'create', [
                {
                    picking_type_id: types[0].id,
                    location_id: quants[0].q.location_id[0],
                    location_dest_id: quants[0].dstId,
                    origin: 'Zwolnienie z kwarantanny',
                    move_ids: moves,
                },
            ]);
            pickingId = Array.isArray(created) ? created[0] : created;
            await rpcCall('stock.picking', 'action_confirm', [[pickingId]]);
            const mv = await rpcSearchRead('stock.move', [['picking_id', '=', pickingId]], ['id']);
            await rpcWrite('stock.move', mv.map((m) => m.id), { picked: true });
            const res = await rpcCall('stock.picking', 'button_validate', [[pickingId]], {
                context: { skip_backorder: true, skip_immediate: true, skip_sms: true, picking_ids_not_to_backorder: [pickingId] },
            });
            const [pk] = await rpcSearchRead('stock.picking', [['id', '=', pickingId]], ['name', 'state']);
            if (!pk || pk.state !== 'done') {
                throw new Error(
                    `Transfer ${pk ? pk.name : pickingId} nie zosta\u0142 zatwierdzony (stan: ${pk ? pk.state : '?'})` +
                        (res && typeof res === 'object' ? ' - Odoo wymaga dodatkowego potwierdzenia, otw\u00f3rz transfer r\u0119cznie.' : '')
                );
            }
            location.reload();
        } catch (e) {
            console.warn('[Odoo Pro] zwolnienie z kwarantanny nieudane', e);
            if (pickingId) {
                try {
                    await rpcCall('stock.picking', 'action_cancel', [[pickingId]]);
                } catch (_) {}
            }
            window.alert(e && e.message ? e.message : String(e));
        } finally {
            rqBusy = false;
            item.classList.remove('o_pro_busy');
        }
    }

    document.addEventListener(
        'click',
        (ev) => {
            const item = ev.target.closest && ev.target.closest('.o_pro_rq_item');
            if (!item) return;
            ev.preventDefault();
            ev.stopPropagation();
            ev.stopImmediatePropagation();
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); // zamknij menu Akcje
            releaseFromQuarantine(item);
        },
        true
    );

    // ---- Magazyn fizyczny (stock.quant): przycisk "Aktualizuj stany" - import stan\u00f3w z Arkuszy Google ----
    // U\u017cytkownik wkleja wiersze skopiowane z arkusza (tabulatory). Kolumny rozpoznajemy po nag\u0142\u00f3wku:
    //   Miejsce | Ilo\u015b\u0107 | KOD | POJEMNO\u015a\u0106 [ml] | KOLOR | WYKO\u0143CZENIE | PRODUCENT   (bez nag\u0142\u00f3wka: ta kolejno\u015b\u0107)
    // Produkt: z kolumny KOD (np. OPAK004), a gdy pusta - dopasowanie po pojemno\u015bci / kolorze / producencie / wyko\u0144czeniu
    // do nazw produkt\u00f3w z wybranej kategorii (S\u0141OIKI = nazwa zaczyna si\u0119 od "HDPE" lub "PET", np. "HDPE 400 ml bia\u0142y standard maropak").
    // Miejsce "2-4-1" -> "<prefiks>/Zapasy/<prefiks>-2-4-1" (prefiks domy\u015blnie "O"; kwarantanna pomijana).
    // Wiersz z samym miejscem (bez ilo\u015bci) = miejsce puste. Arkusz jest "prawd\u0105" dla CA\u0141EJ kategorii produkt\u00f3w
    // (np. wszystkich o kodzie OPAK...): ka\u017cdy stan produktu z kategorii, kt\u00f3rego arkusz nie wymienia (to samo miejsce +
    // produkt), dostaje 0 - tak\u017ce w miejscach, kt\u00f3rych arkusz w og\u00f3le nie zawiera. Produkt\u00f3w spoza kategorii (np. nakr\u0119tek)
    // nie ruszamy. Checkbox "Wyzeruj te\u017c stany poza arkuszem" (domy\u015blnie w\u0142\u0105czony); wy\u0142\u0105czony = stara zasada:
    // zerujemy tylko miejsca wymienione w arkuszu. Kwarantanna zawsze pomini\u0119ta.
    // Pozycje z arkusza, kt\u00f3rych nie ma w Odoo (miejsce albo produkt), s\u0105 pomijane i wypisane w komunikacie.
    // Dwa kroki: "Sprawd\u017a" (podgl\u0105d zmian, nic nie jest zapisywane) -> "Zastosuj" (korekta stan\u00f3w przez
    // inventory_quantity_auto_apply, czyli tak jak edycja w widoku Magazynu fizycznego).
    // filter: pocz\u0105tki nazw (lub kod\u00f3w) produkt\u00f3w, rozdzielone przecinkami (np. "HDPE, PET" albo "OPAK")
    // NAKR\u0118TKI (kod NAK...): arkusz ma kolumny KOD MIEJSCA | Miejsce | Ilo\u015b\u0107 | KOD | POJEMNO\u015a\u0106 | KOLOR | KSZTA\u0141T | WYKO\u0143CZENIE | PRODUCENT,
    // pojemno\u015b\u0107 bywa "500/600" (= nazwa "PP 500, 600 ml"), a kody w arkuszu bywaj\u0105 b\u0142\u0119dne - dlatego verify:true (patrz suMatchVerified):
    // kod jest sprawdzany z opisem (pojemno\u015b\u0107, kolor, kszta\u0142t, producent); gdy si\u0119 nie zgadza albo kodu nie ma w Odoo, szukamy po opisie.
    const SU_CATEGORIES = [
        { key: 'S\u0141OIKI', filter: 'OPAK' },
        { key: 'NAKR\u0118TKI', filter: 'NAK', verify: true },
        { key: 'BUTELKI', filter: 'BUT', verify: true }, // arkusz: KOD | POJEMNO\u015a\u0106 | KOLOR | WYKO\u0143CZENIE | PRODUCENT | MIEJSCE PALETOWE | ILO\u015a\u0106; druga tabela "DO JAKIEJ BUTELKI" jest pomijana
    ];
    // producent z arkusza -> s\u0142owa, kt\u00f3rych szukamy w nazwie produktu (gdy nazwa producenta w Odoo jest inna);
    // obecnie puste: producent "CHI\u0143SKI" z arkusza = s\u0142owo "chinski" w nazwie produktu
    const SU_MAKER_ALIAS = { chinski: ['chinsk'] }; // w Odoo "CHI\u0143SKA" (nakr\u0119tki) / "chinski" (s\u0142oiki)
    const SU_DEFAULT_PREFIX = 'O';
    const SU_DEFAULT_LOT = '1';
    let suBusy = false;

    function suNorm(s) {
        return String(s || '')
            .toLowerCase()
            .replace(/\u0142/g, 'l')
            .normalize('NFD')
            .replace(/[\u0300-\u036f]/g, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function suH(s) {
        return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    }

    function suNum(s) {
        const t = String(s == null ? '' : s).replace(/\s/g, '').replace(',', '.');
        if (t === '') return null;
        return /^-?\d+(\.\d+)?$/.test(t) ? parseFloat(t) : NaN;
    }

    function suFmt(n) {
        return Number(n).toLocaleString('pl-PL', { maximumFractionDigits: 3 });
    }

    const SU_COLS = {
        loc: ['miejsce', 'lokalizacja', 'lokacja', 'miejsce paletowe'],
        qty: ['ilosc', 'stan', 'na stanie'],
        code: ['kod', 'kod towaru', 'symbol'],
        cap: ['pojemnosc [ml]', 'pojemnosc', 'ml'],
        color: ['kolor'],
        shape: ['ksztalt'],
        finish: ['wykonczenie', 'wykoncenie'],
        maker: ['producent'],
    };

    function suParse(text) {
        const lines = String(text || '').split(/\r?\n/).filter((l) => l.trim() !== '');
        const errors = [];
        if (!lines.length) return { rows: [], errors: ['Nie wklejono \u017cadnych wierszy'] };
        let idx = { loc: 0, qty: 1, code: 2, cap: 3, color: 4, finish: 5, maker: 6 };
        // uk\u0142ad nakr\u0119tek bez nag\u0142\u00f3wka: pierwsza kolumna to 10-cyfrowy KOD MIEJSCA
        if (/^\d{10}$/.test((lines[0].split('\t')[0] || '').trim())) idx = { loc: 1, qty: 2, code: 3, cap: 4, color: 5, shape: 6, finish: 7, maker: 8 };
        const rows = [];
        const skipped = []; // wiersze z bloku "DO JAKIEJ BUTELKI" (zakr\u0119tki do butelek) - nie s\u0105 butelkami
        let skipBlock = false;
        lines.forEach((raw, i) => {
            const n = i + 1;
            const c = raw.split('\t').map((x) => x.trim());
            const nc = c.map(suNorm);
            // wiersz nag\u0142\u00f3wka (te\u017c w \u015brodku arkusza - kolejna tabela pod spodem)
            if (nc.some((x) => SU_COLS.loc.includes(x)) && nc.some((x) => SU_COLS.qty.includes(x))) {
                skipBlock = nc.some((x) => /do jakiej/.test(x));
                if (!skipBlock) {
                    idx = {};
                    Object.keys(SU_COLS).forEach((k) => {
                        const j = nc.findIndex((x) => SU_COLS[k].includes(x));
                        if (j >= 0) idx[k] = j;
                    });
                }
                return;
            }
            if (skipBlock) {
                if (c.some(Boolean)) skipped.push(c.filter(Boolean).join(' | '));
                return;
            }
            const get = (k) => (idx[k] == null ? '' : c[idx[k]] || '');
            const loc = get('loc');
            if (!loc) return;
            if (!/^\d+(-\d+)+$/.test(loc)) {
                errors.push(`Linia ${n}: nieprawid\u0142owe miejsce "${loc}" (oczekiwano np. 2-4-1)`);
                return;
            }
            const qty = suNum(get('qty'));
            if (Number.isNaN(qty) || (qty !== null && qty < 0)) {
                errors.push(`Linia ${n}: b\u0142\u0119dna ilo\u015b\u0107 "${get('qty')}"`);
                return;
            }
            const row = { n, loc, qty, code: get('code'), cap: get('cap'), color: get('color'), shape: get('shape'), finish: get('finish'), maker: get('maker') };
            if (qty !== null && qty > 0 && !row.code && !/\d/.test(row.cap)) {
                errors.push(`Linia ${n} (${loc}): brak kodu i pojemno\u015bci - nie wiadomo, o jaki produkt chodzi`);
                return;
            }
            rows.push(row);
        });
        if (!rows.length && !errors.length) errors.push('Nie znaleziono wierszy z miejscem');
        return { rows, errors, skipped };
    }

    const SU_COLORS = {
        czarny: ['czarn'],
        bialy: ['bial'],
        transparentny: ['transp', 'przezr'],
        niebieski: ['niebiesk'],
        amber: ['amber', 'braz'],
        brazowy: ['braz', 'amber'],
        zielony: ['zielon'],
        czerwony: ['czerw'],
        fioletowy: ['fiolet'],
    };

    // ---- tryb verify (NAKR\u0118TKI): dopasowanie z kontrol\u0105 kodu wzgl\u0119dem opisu ----
    const suNums = (s) => (String(s || '').match(/\d+/g) || []).map(Number);
    // liczby pojemno\u015bci z nazwy produktu: "PP 250, 400 ml ..." -> [250, 400]
    const suNameCaps = (name) => {
        const m = String(name).match(/^(.*?)\bml\b/i);
        return m ? suNums(m[1]) : [];
    };
    const suShapeKey = (s) => { const t = suNorm(s); return /ryflow/.test(t) ? 'ryflow' : /gladk/.test(t) ? 'gladk' : ''; };
    const suFinKey = (s) => { const t = suNorm(s); return /\bmat\b/.test(t) ? 'mat' : /polysk/.test(t) ? 'polysk' : ''; };

    // lista niezgodno\u015bci opisu wiersza z produktem (pusta = pasuje); wyko\u0144czenia nie sprawdzamy (w nazwach polipack/onplast go nie ma)
    function suConflicts(row, p) {
        const name = suNorm(p.name);
        const bad = [];
        const caps = suNums(row.cap);
        if (caps.length) {
            const pc = suNameCaps(name);
            if (!caps.every((c) => pc.includes(c))) bad.push('pojemno\u015b\u0107');
        }
        const col = suNorm(row.color);
        if (col && !(SU_COLORS[col] || [col.slice(0, 5)]).some((k) => name.includes(k))) bad.push('kolor');
        const mk = suNorm(row.maker).split(' ')[0];
        if (mk && !(SU_MAKER_ALIAS[mk] || [mk]).some((k) => name.includes(k))) bad.push('producent');
        const sh = suShapeKey(row.shape);
        const psh = suShapeKey(name);
        if (sh && psh && sh !== psh) bad.push('kszta\u0142t');
        return bad;
    }

    function suByAttrs(row, products) {
        let c = products.filter((p) => !suConflicts(row, p).length);
        if (c.length > 1) {
            const fin = suFinKey(row.finish);
            const byFin = fin ? c.filter((p) => suFinKey(p.name) === fin) : [];
            if (byFin.length) c = byFin;
        }
        return c;
    }

    // zwraca produkt, 'ambiguous' albo null; ostrze\u017cenia dopisuje do row.warns
    function suMatchVerified(row, products) {
        row.warns = [];
        const code = row.code.trim();
        const desc = [row.cap, row.color, row.shape, row.finish, row.maker].filter(Boolean).join(' / ');
        const fromAttrs = (why) => {
            const c = suByAttrs(row, products);
            if (c.length === 1) {
                row.warns.push(`Linia ${row.n} (${row.loc}): ${why} - u\u017cyto [${c[0].default_code}] po opisie (${desc})`);
                return c[0];
            }
            if (c.length > 1) return 'ambiguous';
            row.why = why;
            return null;
        };
        if (code) {
            const hit = products.filter((p) => String(p.default_code || '').toLowerCase() === code.toLowerCase());
            if (hit.length > 1) return 'ambiguous';
            if (!hit.length) return fromAttrs(`kodu ${code} nie ma w Odoo`);
            const bad = suConflicts(row, hit[0]);
            if (bad.length) return fromAttrs(`kod ${code} nie pasuje do opisu (${bad.join(', ')})`);
            const f = suFinKey(row.finish);
            const pf = suFinKey(hit[0].name);
            if (f && pf && f !== pf) row.warns.push(`Linia ${row.n} (${row.loc}): kod ${code} ma inne wyko\u0144czenie ni\u017c w arkuszu (${row.finish}) - u\u017cyto kodu`);
            return hit[0];
        }
        const c = suByAttrs(row, products);
        if (c.length === 1) return c[0];
        return c.length ? 'ambiguous' : null;
    }

    // zwraca produkt, 'ambiguous' albo null
    function suMatchProduct(row, products) {
        const code = row.code.trim().toLowerCase();
        if (code) {
            let hit = products.filter((p) => String(p.default_code || '').toLowerCase() === code);
            if (!hit.length && /^\d+$/.test(code)) {
                const tail = code.padStart(3, '0');
                hit = products.filter((p) => new RegExp(tail + '$').test(String(p.default_code || '')));
            }
            return hit.length === 1 ? hit[0] : hit.length ? 'ambiguous' : null;
        }
        let c = products.map((p) => ({ p, name: suNorm(p.name) }));
        const cap = suNum(row.cap);
        if (cap) c = c.filter((x) => new RegExp('(^|[^0-9])' + cap + '\\s*ml').test(x.name));
        const col = suNorm(row.color);
        if (col) {
            const keys = SU_COLORS[col] || [col.slice(0, 5)];
            c = c.filter((x) => keys.some((k) => x.name.includes(k)));
        }
        const mk = suNorm(row.maker).split(' ')[0];
        if (mk) {
            const mkeys = SU_MAKER_ALIAS[mk] || [mk];
            c = c.filter((x) => mkeys.some((k) => x.name.includes(k)));
        }
        if (c.length > 1) {
            const fin = suNorm(row.finish);
            const pref = /mat/.test(fin) ? ['standard', 'mat'] : /polysk/.test(fin) ? ['polysk'] : [];
            const byFin = pref.length ? c.filter((x) => pref.some((k) => x.name.includes(k))) : [];
            if (byFin.length) c = byFin;
        }
        return c.length === 1 ? c[0].p : c.length ? 'ambiguous' : null;
    }

    async function suPlan(opts) {
        let { rows, errors, skipped } = suParse(opts.text);
        const warnings = [];
        if (errors.length) return { errors };
        const term = opts.filter.trim();
        const terms = term.split(/[,;]/).map((t) => t.trim()).filter(Boolean);
        if (!terms.length) return { errors: ['Podaj filtr produkt\u00f3w (np. HDPE, PET) - bez niego nie wiadomo, jakie produkty aktualizowa\u0107'] };
        const conds = [];
        terms.forEach((t) => {
            conds.push(['name', '=ilike', t + '%'], ['default_code', '=ilike', t + '%']);
        });
        // tryb z kontrol\u0105 opisu: wybrana kategoria NAKR\u0118TKI, albo arkusz ma kolumn\u0119 KSZTA\u0141T, albo filtr to NAK... (niezale\u017cnie od listy kategorii)
        const verify = !!opts.verify || rows.some((r) => r.shape) || terms.every((t) => /^(nak|but)/i.test(t));
        const pdomain = [...Array(conds.length - 1).fill('|'), ...conds];
        const products = await rpcSearchRead('product.product', pdomain, ['default_code', 'name', 'tracking']);
        if (!products.length) return { errors: [`Nie znaleziono produkt\u00f3w pasuj\u0105cych do "${term}"`] };
        const pById = new Map(products.map((p) => [p.id, p]));
        const pLabel = (p) => `${p.default_code ? '[' + p.default_code + '] ' : ''}${p.name}`;

        const errs = [];
        const notAdded = []; // pozycje z arkusza pomini\u0119te, bo ich nie ma w Odoo
        // produkty
        rows.forEach((r) => {
            if (r.qty === null && !r.code && !/\d/.test(r.cap)) return; // samo miejsce = puste
            if (r.qty === null) return;
            const m = verify ? suMatchVerified(r, products) : suMatchProduct(r, products);
            if (m === 'ambiguous') errs.push(`Linia ${r.n} (${r.loc}): niejednoznaczny produkt (${r.code || [r.cap, r.color, r.finish, r.maker].join(' / ')}) - uzupe\u0142nij kolumn\u0119 KOD`);
            else if (!m) r.noProduct = `Linia ${r.n} (${r.loc}): nie ma takiego produktu w Odoo (${[r.code, r.cap, r.color, r.shape, r.finish, r.maker].filter(Boolean).join(' / ')}) w\u015br\u00f3d "${term}"${r.why ? ' - ' + r.why : ''} - nie dodano`;
            else r.product = m;
        });
        // miejsca
        const pfx = opts.prefix.trim() || SU_DEFAULT_PREFIX;
        const locNames = [...new Set(rows.map((r) => `${pfx}/Zapasy/${pfx}-${r.loc}`))];
        const locRes = await rpcSearchRead(
            'stock.location',
            [['usage', '=', 'internal'], ['complete_name', 'in', locNames]],
            ['complete_name', 'company_id']
        );
        const locByName = new Map(locRes.map((l) => [l.complete_name, l]));
        rows.forEach((r) => {
            const l = locByName.get(`${pfx}/Zapasy/${pfx}-${r.loc}`);
            if (!l) {
                // puste miejsce (brak ilo\u015bci = 0), kt\u00f3rego nie ma w Odoo: nie ma czego zerowa\u0107
                r.skip = true;
                if (r.qty) notAdded.push(`Linia ${r.n}: nie ma miejsca ${pfx}/Zapasy/${pfx}-${r.loc} (ilo\u015b\u0107 ${suFmt(r.qty)}) - nie dodano`);
            } else {
                r.location = l;
                if (r.noProduct) notAdded.push(r.noProduct);
                else if (r.warns) warnings.push(...r.warns);
            }
        });
        if (errs.length) return { errors: errs };

        // duplikaty (to samo miejsce + produkt): sumujemy
        const target = new Map(); // "locId|pid" -> { location, product, qty }
        rows = rows.filter((r) => !r.skip);
        rows.forEach((r) => {
            if (!r.product || r.qty === null) return;
            const k = `${r.location.id}|${r.product.id}`;
            const t = target.get(k);
            if (t) t.qty += r.qty;
            else target.set(k, { location: r.location, product: r.product, qty: r.qty });
        });

        // aktualne stany produkt\u00f3w kategorii (bez kwarantanny)
        const quants = await rpcSearchRead(
            'stock.quant',
            [
                ['product_id', 'in', products.map((p) => p.id)],
                ['location_id.usage', '=', 'internal'],
                ['location_id.complete_name', 'not ilike', 'kwarantanna'],
            ],
            ['product_id', 'location_id', 'lot_id', 'quantity']
        );
        const byKey = new Map();
        quants.forEach((q) => {
            if (!q.quantity) return;
            const k = `${q.location_id[0]}|${q.product_id[0]}`;
            if (!byKey.has(k)) byKey.set(k, []);
            byKey.get(k).push(q);
        });

        const changes = []; // { kind: 'set'|'create'|'zero', loc, product, quants, from, to }
        const unchanged = [];
        const sheetLocIds = new Set(rows.map((r) => r.location.id));
        const keys = new Set([...target.keys()]);
        byKey.forEach((qs, k) => {
            const locId = parseInt(k.split('|')[0], 10);
            // zerujemy wszystko, czego arkusz nie wymienia (albo - bez zeroAll - tylko w miejscach z arkusza)
            if (opts.zeroAll || sheetLocIds.has(locId)) keys.add(k);
        });
        let outside = 0; // zerowania w miejscach, kt\u00f3rych arkusz w og\u00f3le nie wymienia
        keys.forEach((k) => {
            const t = target.get(k);
            const qs = byKey.get(k) || [];
            const cur = qs.reduce((a, q) => a + q.quantity, 0);
            const to = t ? t.qty : 0;
            const p = t ? t.product : pById.get(parseInt(k.split('|')[1], 10));
            const loc = t ? t.location : { id: qs[0].location_id[0], complete_name: qs[0].location_id[1], company_id: null };
            if (Math.abs(cur - to) < 1e-6) {
                if (to > 0) unchanged.push({ loc, p });
                return;
            }
            if (qs.length > 1 && to > 0) {
                errs.push(`${loc.complete_name}, ${pLabel(p)}: kilka partii w jednym miejscu (${qs.length}) - zaktualizuj r\u0119cznie`);
                return;
            }
            const out = !t && !sheetLocIds.has(loc.id);
            if (out) outside++;
            changes.push({ kind: !qs.length ? 'create' : to === 0 ? 'zero' : 'set', loc, p, quants: qs, from: cur, to, outside: out });
        });
        if (errs.length) return { errors: errs };
        changes.sort((a, b) => a.loc.complete_name.localeCompare(b.loc.complete_name, 'pl', { numeric: true }));
        return {
            changes,
            unchanged: unchanged.length,
            outside,
            notAdded,
            warnings,
            skipped: skipped || [],
            lot: opts.lot.trim() || SU_DEFAULT_LOT,
            label: pLabel,
        };
    }

    function suPlanHtml(plan) {
        const kindTxt = { set: 'zmiana', create: 'nowy stan', zero: 'zerowanie' };
        let h = '';
        if (!plan.changes.length) {
            h += '<div>Brak zmian - stany w Odoo zgadzaj\u0105 si\u0119 z arkuszem.</div>';
        } else {
            h += '<table class="o_pro_su_tbl"><thead><tr><th>Miejsce</th><th>Produkt</th><th class="n">By\u0142o</th><th class="n">B\u0119dzie</th><th></th></tr></thead><tbody>';
            plan.changes.forEach((c) => {
                h += `<tr class="o_pro_su_${c.kind}"><td>${suH(c.loc.complete_name.replace(/^.*\//, ''))}</td><td>${suH(plan.label(c.p))}</td><td class="n">${suFmt(c.from)}</td><td class="n">${suFmt(c.to)}</td><td>${kindTxt[c.kind]}${c.outside ? ' (poza arkuszem)' : ''}</td></tr>`;
            });
            h += '</tbody></table>';
        }
        h += `<div class="o_pro_su_sum">Do zmiany: <b>${plan.changes.length}</b> \u00b7 bez zmian: ${plan.unchanged}`;
        if (plan.outside) h += ` \u00b7 w tym zerowa\u0144 poza arkuszem: <b>${plan.outside}</b>`;
        h += '</div>';
        if (plan.notAdded.length) {
            h += `<div class="o_pro_su_warn"><b>Nie dodano (brak w Odoo): ${plan.notAdded.length}</b><br>${plan.notAdded.map(suH).join('<br>')}</div>`;
        }
        if (plan.skipped && plan.skipped.length) {
            h += `<div class="o_pro_su_warn"><b>Pomini\u0119to tabel\u0119 \u201eDO JAKIEJ BUTELKI\u201d (to nie butelki, wierszy: ${plan.skipped.length})</b><br>${plan.skipped.map(suH).join('<br>')}</div>`;
        }
        if (plan.warnings && plan.warnings.length) {
            h += `<div class="o_pro_su_warn"><b>Uwaga - dopasowano inaczej ni\u017c w arkuszu: ${plan.warnings.length}</b><br>${plan.warnings.map(suH).join('<br>')}</div>`;
        }
        return h;
    }

    // mode 'count' = tylko wpisz "Przeliczone" (inventory_quantity, bez zatwierdzania); inaczej od razu zastosuj
    async function suApply(plan, mode) {
        const field = mode === 'count' ? 'inventory_quantity' : 'inventory_quantity_auto_apply';
        const extra = mode === 'count' ? { inventory_quantity_set: true } : {};
        const ctx = { context: { inventory_mode: true } };
        const sess = (window.odoo && window.odoo.__session_info__) || {};
        const companyFallback = sess.user_companies && sess.user_companies.current_company;
        const lotCache = new Map();
        const lotFor = async (c) => {
            if (c.p.tracking === 'none') return false;
            if (lotCache.has(c.p.id)) return lotCache.get(c.p.id);
            const found = await rpcSearchRead('stock.lot', [['product_id', '=', c.p.id], ['name', '=', plan.lot]], ['id'], { limit: 1 });
            let id;
            if (found.length) id = found[0].id;
            else {
                const co = (c.loc.company_id && c.loc.company_id[0]) || companyFallback;
                const vals = { name: plan.lot, product_id: c.p.id };
                if (co) vals.company_id = co;
                const created = await rpcCall('stock.lot', 'create', [vals]);
                id = Array.isArray(created) ? created[0] : created;
            }
            lotCache.set(c.p.id, id);
            return id;
        };
        let done = 0;
        try {
            for (const c of plan.changes) {
                if (c.kind === 'create') {
                    const vals = Object.assign({ product_id: c.p.id, location_id: c.loc.id, [field]: c.to }, extra);
                    const lot = await lotFor(c);
                    if (lot) vals.lot_id = lot;
                    await rpcCall('stock.quant', 'create', [vals], ctx);
                } else {
                    // jedna partia (set) albo wiele (zero): ustawiamy docelow\u0105 ilo\u015b\u0107 ka\u017cdej
                    for (const q of c.quants) {
                        await rpcCall('stock.quant', 'write', [[q.id], Object.assign({ [field]: c.to }, extra)], ctx);
                    }
                }
                done++;
            }
        } catch (e) {
            throw new Error(`Zapisano ${done} z ${plan.changes.length} zmian, potem b\u0142\u0105d: ${e && e.message ? e.message : e}\nUruchom "Sprawd\u017a" ponownie, aby zobaczy\u0107, co zosta\u0142o.`);
        }
        return done;
    }

    function suOpenOverlay() {
        if (document.querySelector('.o_pro_imp_overlay.o_pro_su')) return;
        const cat0 = SU_CATEGORIES[0];
        const ov = document.createElement('div');
        ov.className = 'o_pro_imp_overlay o_pro_su';
        ov.innerHTML =
            '<div class="o_pro_imp_box o_pro_su_box">' +
            '<div class="o_pro_imp_title">Aktualizuj stany z arkusza</div>' +
            '<div class="o_pro_su_form">' +
            '<label>Kategoria<select class="o_pro_su_cat">' +
            SU_CATEGORIES.map((c) => `<option>${suH(c.key)}</option>`).join('') +
            '</select></label>' +
            `<label>Nazwa produktu zaczyna si\u0119 od<input class="o_pro_su_filter" value="${suH(cat0.filter)}"></label>` +
            `<label>Prefiks miejsc<input class="o_pro_su_prefix" size="4" value="${suH(SU_DEFAULT_PREFIX)}"></label>` +
            `<label>Partia dla nowych<input class="o_pro_su_lot" size="6" value="${suH(SU_DEFAULT_LOT)}"></label>` +
            '<label class="o_pro_su_chk"><span><input type="checkbox" class="o_pro_su_zeroall" checked> Wyzeruj stany poza arkuszem</span></label>' +
            '</div>' +
            '<textarea class="o_pro_imp_text" rows="10" spellcheck="false" placeholder="Wklej tutaj dane z arkusza"></textarea>' +
            '<div class="o_pro_imp_msg o_pro_su_out"></div>' +
            '<div class="o_pro_imp_bar">' +
            '<button type="button" class="btn btn-secondary o_pro_su_close">Zamknij</button>' +
            '<button type="button" class="btn btn-secondary o_pro_su_check">Sprawd\u017a</button>' +
            '<button type="button" class="btn btn-primary o_pro_su_count" disabled title="Wpisuje tylko Przeliczone - stan w Odoo zmieni si\u0119 dopiero po natywnym Zastosuj wszystko">Zastosuj</button>' +
            '</div></div>';
        document.body.appendChild(ov);
        const q = (s) => ov.querySelector(s);
        const out = q('.o_pro_su_out');
        const countBtn = q('.o_pro_su_count');
        const applyBtn = countBtn; // jedyny przycisk zapisu: "Zastosuj" (zapis jako inwentaryzacja)
        let plan = null;
        const reset = () => {
            plan = null;
            applyBtn.disabled = true;
            countBtn.disabled = true;
        };
        const show = (cls, html) => {
            out.className = 'o_pro_imp_msg o_pro_su_out' + (cls ? ' ' + cls : '');
            out.innerHTML = html;
        };
        q('.o_pro_su_cat').addEventListener('change', (e) => {
            const c = SU_CATEGORIES.find((x) => x.key === e.target.value);
            if (c) q('.o_pro_su_filter').value = c.filter;
            reset();
        });
        ov.querySelectorAll('input,textarea').forEach((el) => {
            el.addEventListener('input', reset);
            el.addEventListener('change', reset);
        });
        q('.o_pro_su_close').addEventListener('click', () => ov.remove());
        ov.addEventListener('mousedown', (e) => {
            if (e.target === ov) ov.remove();
        });
        q('.o_pro_su_check').addEventListener('click', async () => {
            if (suBusy) return;
            suBusy = true;
            reset();
            show('', 'Sprawdzanie\u2026');
            try {
                const cat = SU_CATEGORIES.find((x) => x.key === q('.o_pro_su_cat').value) || {};
                const res = await suPlan({
                    verify: !!cat.verify,
                    text: q('.o_pro_imp_text').value,
                    filter: q('.o_pro_su_filter').value,
                    prefix: q('.o_pro_su_prefix').value,
                    lot: q('.o_pro_su_lot').value,
                    zeroAll: q('.o_pro_su_zeroall').checked,
                });
                if (res.errors) {
                    show('o_pro_imp_err', 'Nic nie zapisano. Popraw:<br>' + res.errors.map(suH).join('<br>'));
                } else {
                    plan = res;
                    show('', suPlanHtml(res));
                    applyBtn.disabled = countBtn.disabled = !res.changes.length;
                }
            } catch (e) {
                show('o_pro_imp_err', suH(e && e.message ? e.message : e));
            } finally {
                suBusy = false;
            }
        });
        const run = async (mode) => {
            if (suBusy || !plan) return;
            suBusy = true;
            applyBtn.disabled = countBtn.disabled = true;
            show('', 'Zapisywanie\u2026');
            try {
                const n = await suApply(plan, mode);
                show(
                    'o_pro_imp_ok',
                    mode === 'count'
                        ? `Zapisano inwentaryzacj\u0119: ${n} pozycji (kolumny Przeliczone / R\u00f3\u017cnica). Stan zmieni si\u0119 po \u201eZastosuj wszystko\u201d. Od\u015bwie\u017cam list\u0119\u2026`
                        : `Zaktualizowano ${n} pozycji. Od\u015bwie\u017cam list\u0119\u2026`
                );
                setTimeout(() => location.reload(), 900);
            } catch (e) {
                console.warn('[Odoo Pro] aktualizacja stan\u00f3w nieudana', e);
                show('o_pro_imp_err', suH(e && e.message ? e.message : e));
            } finally {
                suBusy = false;
            }
        };
        countBtn.addEventListener('click', () => run('count'));
    }

    function scanStockUpdate() {
        // przycisk "Import" po lewej stronie pagera (wstawiany od razu po pojawieniu sie panelu, bez czekania na tabele)
        const list = document.querySelector('.o_list_view.o_inventory_report_list_view');
        if (!list || document.body.classList.contains('o_pro_qv')) return;
        const cpPager = list.querySelector('.o_cp_pager');
        if (!cpPager || !list.querySelector('.o_control_panel_main_buttons')) return;
        let btn = list.querySelector('.o_pro_su_btn');
        if (!btn) {
            btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn btn-secondary o_pro_su_btn';
            btn.textContent = 'Import';
            btn.addEventListener('click', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                suOpenOverlay();
            });
        }
        if (btn.parentElement !== cpPager || cpPager.firstChild !== btn) cpPager.insertBefore(btn, cpPager.firstChild);
    }

    // ---- Wydania wewn\u0119trzne: ukrycie przycisku "Umie\u015b\u0107 w Paczce" (action_put_in_pack) ----
    // Typ transferu pobieramy raz na transfer (cache). Do czasu ustalenia typu przycisk jest ukryty (bez migni\u0119cia).
    const hidePackCache = new Map(); // pickingId -> picking_type_code
    const hidePackPending = new Set();

    function scanHidePutInPack() {
        const btns = document.querySelectorAll('button[name="action_put_in_pack"]');
        if (!btns.length) return;
        const id = getPickingId();
        if (!id) return;
        const code = hidePackCache.get(id);
        if (code === undefined) {
            btns.forEach((b) => b.setAttribute('data-pro-pack', 'pending'));
            if (hidePackPending.has(id)) return;
            hidePackPending.add(id);
            rpcSearchRead('stock.picking', [['id', '=', id]], ['picking_type_code'])
                .then((r) => hidePackCache.set(id, r && r[0] ? r[0].picking_type_code : ''))
                .catch((e) => {
                    hidePackCache.set(id, '');
                    console.warn('[Odoo Pro] nie uda\u0142o si\u0119 ustali\u0107 typu transferu', e);
                })
                .finally(() => {
                    hidePackPending.delete(id);
                    scanHidePutInPack();
                });
            return;
        }
        const v = code === 'internal' ? 'hide' : 'show';
        btns.forEach((b) => {
            if (b.getAttribute('data-pro-pack') !== v) b.setAttribute('data-pro-pack', v);
        });
    }

    // ---- Magazyn fizyczny: filtr \"Wydanie\" (surowce z wybranego wydania, same nazwy) ----
    // Odoo 19 (tryb produkcyjny) nie wystawia modelu wyszukiwarki, wi\u0119c filtr dzia\u0142a na poziomie zapyta\u0144:
    // do wywo\u0142a\u0144 stock.quant dopisywana jest domena product_id in [surowce wydania].
    // Stan w sessionStorage; zmiana filtra = prze\u0142adowanie strony.
    const ISSUE_PICK_FAVORITE = 'Magazyn fizyczny';
    const ISSUE_PICK_LIMIT = 5;
    const ISSUE_PICK_PREFIX = 'WH/INT/%';
    const ISSUE_STORE_KEY = 'odooPro.issueFilter';
    const ISSUE_QUANT_METHODS = new Set([
        'search_read', 'web_search_read', 'search_count', 'read_group', 'web_read_group', 'search', 'search_fetch',
    ]);
    let issueSearchTimer = null;
    let issueSearchSeq = 0;

    function getIssueFilter() {
        try {
            return JSON.parse(sessionStorage.getItem(ISSUE_STORE_KEY) || 'null');
        } catch (e) {
            return null;
        }
    }

    function setIssueFilter(v) {
        try {
            if (v) sessionStorage.setItem(ISSUE_STORE_KEY, JSON.stringify(v));
            else sessionStorage.removeItem(ISSUE_STORE_KEY);
        } catch (e) {
            console.warn('[Odoo Pro] nie zapisano filtra wydania:', e);
        }
    }

    // Lista stan\u00f3w otwarta z produktu: pierwsze zapytanie o dane idzie od razu z sortowaniem po dacie wa\u017cno\u015bci.
    // Zapisany filtr / widok potrafi narzuci\u0107 sortowanie po miejscu, kt\u00f3re wygrywa z default_order widoku -
    // zmiana order w samym zapytaniu jest odporna na to (i na cache widok\u00f3w), wi\u0119c lista nie przeskakuje.
    function forceQuantOrder(bodyText) {
        if (quantOrderLeft <= 0 || Date.now() >= quantSortUntil) return bodyText;
        if (typeof bodyText !== 'string' || !bodyText.includes('stock.quant') || !bodyText.includes('web_search_read')) return bodyText;
        let data;
        try {
            data = JSON.parse(bodyText);
        } catch (e) {
            return bodyText;
        }
        const p = data && data.params;
        if (!p || p.model !== 'stock.quant' || p.method !== 'web_search_read') return bodyText;
        const kw = p.kwargs && typeof p.kwargs === 'object' ? p.kwargs : (p.kwargs = {});
        const field = QUANT_SORT_FIELDS[0];
        const cur = typeof kw.order === 'string' ? kw.order.trim() : '';
        quantOrderLeft--;
        if (cur.startsWith(field)) return bodyText;
        kw.order = field + ' asc' + (cur ? ', ' + cur : '');
        return JSON.stringify(data);
    }

    function injectIssueDomain(bodyText) {
        return forceQuantOrder(qvRewriteInDate(injectQvDomain(relocInject(injectIssueDomainOnly(bodyText)))));
    }

    function injectIssueDomainOnly(bodyText) {
        const f = getIssueFilter();
        if (!f || !Array.isArray(f.ids) || !f.ids.length || typeof bodyText !== 'string') return bodyText;
        let data;
        try {
            data = JSON.parse(bodyText);
        } catch (e) {
            return bodyText;
        }
        const p = data && data.params;
        if (!p || p.model !== 'stock.quant' || !ISSUE_QUANT_METHODS.has(p.method)) return bodyText;
        // Odoo 19 przekazuje domen\u0119 albo w kwargs.domain, albo jako pierwszy argument -
        // nigdy w obu miejscach naraz (inaczej: \"got multiple values for argument 'domain'\").
        const clause = ['product_id', 'in', f.ids];
        const args = Array.isArray(p.args) ? p.args : [];
        const kw = p.kwargs && typeof p.kwargs === 'object' ? p.kwargs : {};
        if (Array.isArray(kw.domain)) {
            kw.domain = [...kw.domain, clause];
        } else if (Array.isArray(args[0])) {
            args[0] = [...args[0], clause];
        } else if (args.length === 0 && !('domain' in kw)) {
            kw.domain = [clause];
        } else {
            return bodyText; // nieznany kszta\u0142t wywo\u0142ania - nie ingerujemy
        }
        p.args = args;
        p.kwargs = kw;
        return JSON.stringify(data);
    }

    (function installIssueRequestHook() {
        const origFetch = window.fetch;
        window.fetch = function (input, init) {
            const url = typeof input === 'string' ? input : (input && input.url) || '';
            if (init && typeof init.body === 'string' && url.includes('/web/dataset/call_kw/')) {
                const body = injectIssueDomain(init.body);
                if (body !== init.body) init = Object.assign({}, init, { body });
            }
            return origFetch.call(this, input, init);
        };

        const XHR = XMLHttpRequest.prototype;
        const origOpen = XHR.open;
        const origSend = XHR.send;
        XHR.open = function (method, url) {
            this.__proUrl = String(url || '');
            return origOpen.apply(this, arguments);
        };
        XHR.send = function (body) {
            if (this.__proUrl && this.__proUrl.includes('/web/dataset/call_kw/')) body = injectIssueDomain(body);
            return origSend.call(this, body);
        };
    })();

    function isPhysicalStockMenu(menu) {
        // lista Magazynu fizycznego (stock.quant) jest otwarta - nie zalezy od nazwy ulubionego filtra
        if (document.querySelector('.o_list_view.o_inventory_report_list_view') && menu.querySelector('.o_filter_menu')) return true;
        return [...menu.querySelectorAll('.o_favorite_menu .o_favorite_item')].some(
            (el) => el.textContent.trim() === ISSUE_PICK_FAVORITE
        );
    }

    // ---- Lista wyda\u0144: element w <body>, pozycjonowany NAD polem wyszukiwania ----
    let issuePopInput = null;

    function ensureIssuePop() {
        let pop = document.querySelector('.o_pro_issue_pop');
        if (!pop) {
            pop = document.createElement('div');
            pop.className = 'o_pro_issue_pop';
            pop.style.display = 'none';
            document.body.appendChild(pop);
        }
        return pop;
    }

    function positionIssuePop() {
        const pop = document.querySelector('.o_pro_issue_pop');
        if (!pop || pop.style.display === 'none' || !issuePopInput || !issuePopInput.isConnected) return;
        const r = issuePopInput.getBoundingClientRect();
        pop.style.left = r.left + 'px';
        pop.style.width = r.width + 'px';
        pop.style.bottom = window.innerHeight - r.top + 4 + 'px';
    }

    function hideIssuePop() {
        const pop = document.querySelector('.o_pro_issue_pop');
        if (pop) pop.style.display = 'none';
        issuePopInput = null;
    }

    function renderIssueResults(items) {
        const pop = ensureIssuePop();
        pop.textContent = '';
        if (!items.length) {
            const empty = document.createElement('div');
            empty.className = 'o_pro_issue_pop_empty';
            empty.textContent = 'Brak wyda\u0144';
            pop.appendChild(empty);
            return;
        }
        items.forEach((it) => {
            const el = document.createElement('div');
            el.className = 'o_pro_issue_pop_item';
            el.title = it.name;
            el.textContent = it.name;
            // mousedown zamiast click: pole nie traci focusu przed wyborem
            el.addEventListener('mousedown', (ev) => {
                ev.preventDefault();
                ev.stopPropagation();
                hideIssuePop();
                applyIssuePicking(it);
            });
            pop.appendChild(el);
        });
    }

    function loadIssuePickings(q) {
        const seq = ++issueSearchSeq;
        const domain = [['name', '=ilike', ISSUE_PICK_PREFIX]];
        if (q) domain.push(['name', 'ilike', q]);
        return rpcSearchRead('stock.picking', domain, ['name'], {
            limit: ISSUE_PICK_LIMIT,
            order: 'id desc', // najnowsze na g\u00f3rze
        }).then((rows) => {
            if (seq !== issueSearchSeq) return;
            renderIssueResults(rows.map((r) => ({ id: r.id, name: r.name })));
        });
    }

    function showIssueList(input) {
        issuePopInput = input;
        const pop = ensureIssuePop();
        pop.style.display = 'block';
        positionIssuePop();
        loadIssuePickings(input.value.trim()).catch((err) => {
            console.warn('[Odoo Pro] szukanie wyda\u0144:', err);
            renderIssueResults([]);
        });
    }

    async function applyIssuePicking(pick) {
        const toggler = document.querySelector('.o_searchview_dropdown_toggler');
        if (toggler && toggler.getAttribute('aria-expanded') === 'true') toggler.click();
        try {
            const moves = await rpcSearchRead(
                'stock.move',
                [['picking_id', '=', pick.id], ['product_id', '!=', false]],
                ['product_id']
            );
            const ids = [...new Set(moves.map((m) => m.product_id[0]))];
            if (!ids.length) {
                issueToast('Wydanie ' + pick.name + ' nie ma surowc\u00f3w');
                return;
            }
            setIssueFilter({ id: pick.id, name: pick.name, ids });
            location.reload();
        } catch (err) {
            console.warn('[Odoo Pro] wydanie:', err);
            issueToast('Nie uda\u0142o si\u0119 zastosowa\u0107 wydania ' + pick.name);
        }
    }

    function clearIssueFilter() {
        setIssueFilter(null);
        location.reload();
    }

    function issueToast(text) {
        let t = document.querySelector('.o_pro_issue_toast');
        if (!t) {
            t = document.createElement('div');
            t.className = 'o_pro_issue_toast';
            document.body.appendChild(t);
        }
        t.textContent = text;
        t.classList.add('show');
        clearTimeout(t._hideTimer);
        t._hideTimer = setTimeout(() => t.classList.remove('show'), 3500);
    }

    // Facet wydania w pasku wyszukiwania Odoo. Zabezpieczenie: najwy\u017cej 5 wstawie\u0144 na sekund\u0119.
    const issueFacetInserts = [];
    function canInsertIssueFacet() {
        const now = Date.now();
        while (issueFacetInserts.length && now - issueFacetInserts[0] > 1000) issueFacetInserts.shift();
        if (issueFacetInserts.length >= 5) {
            console.warn('[Odoo Pro] facet wydania: zbyt cz\u0119ste wstawianie, pomijam');
            return false;
        }
        issueFacetInserts.push(now);
        return true;
    }

    function renderIssueFacet() {
        const f = getIssueFilter();
        const container = document.querySelector('.o_searchview_input_container');
        let facet = document.querySelector('.o_pro_issue_facet');
        if (!f || !container) {
            if (facet) facet.remove();
            return;
        }
        const text = f.name + ' (' + f.ids.length + ')';
        if (facet && facet.parentElement === container) {
            const val = facet.querySelector('.o_facet_value');
            if (val.textContent !== text) val.textContent = text;
            return;
        }
        if (facet) facet.remove();
        if (!canInsertIssueFacet()) return;

        facet = document.createElement('div');
        facet.className =
            'o_searchview_facet o_pro_issue_facet position-relative d-inline-flex align-items-stretch rounded-2 bg-200 text-nowrap mw-100';
        facet.setAttribute('role', 'listitem');
        facet.setAttribute('aria-label', 'Wydanie');

        const label = document.createElement('div');
        label.className = 'o_searchview_facet_label position-relative rounded-start-2 px-1 rounded-end-0 p-0 btn btn-primary';
        const labelSmall = document.createElement('small');
        labelSmall.className = 'px-1';
        labelSmall.textContent = 'Wydanie';
        label.appendChild(labelSmall);

        const values = document.createElement('div');
        values.className = 'o_facet_values position-relative d-flex flex-wrap align-items-center ps-2 rounded-end-2 text-wrap overflow-hidden';
        const val = document.createElement('small');
        val.className = 'o_facet_value text-truncate';
        val.title = f.name;
        val.textContent = text;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'o_facet_remove oi oi-close btn btn-link py-0 px-2 text-danger d-print-none';
        rm.title = 'Usu\u0144';
        rm.setAttribute('aria-label', 'Usu\u0144');
        rm.addEventListener('click', clearIssueFilter);
        values.append(val, rm);

        facet.append(label, values);
        container.insertBefore(facet, container.firstChild);
    }

    function buildIssueBlock(filterMenu) {
        const block = document.createElement('div');
        block.className = 'o_pro_issue_raw';

        const search = document.createElement('input');
        search.type = 'text';
        search.className = 'o_input o_pro_issue_raw_search';
        search.placeholder = 'Szukaj wydania (np. WH/INT)...';
        search.autocomplete = 'off';
        search.addEventListener('keydown', (ev) => ev.stopPropagation());
        search.addEventListener('focus', () => showIssueList(search));
        search.addEventListener('input', () => {
            clearTimeout(issueSearchTimer);
            issueSearchTimer = setTimeout(() => {
                issuePopInput = search;
                loadIssuePickings(search.value.trim()).catch(() => renderIssueResults([]));
            }, 150);
        });
        search.addEventListener('blur', () => {
            setTimeout(() => {
                if (document.activeElement !== search) hideIssuePop();
            }, 200);
        });

        block.appendChild(search);
        filterMenu.appendChild(block);
    }

    window.addEventListener('resize', positionIssuePop);
    window.addEventListener('scroll', positionIssuePop, true);

    function scanIssueRawFilter() {
        renderIssueFacet();
        document.querySelectorAll('.o_search_bar_menu').forEach((menu) => {
            const filterMenu = menu.querySelector('.o_filter_menu');
            if (!filterMenu || filterMenu.querySelector('.o_pro_issue_raw')) return;
            if (!isPhysicalStockMenu(menu)) return;
            buildIssueBlock(filterMenu);
        });
    }

    // ---- Operacje -> "Kwarantanna": Magazyn fizyczny z narzuconym filtrem na miejsce (kwarantanna) ----
    // Pozycja menu jest kopi\u0105 "Magazyn fizyczny" (klik = klik w orygina\u0142 + w\u0142\u0105czenie trybu). Tryb \u017cyje w sessionStorage
    // (prze\u017cywa F5): liczba = czas klikni\u0119cia (jeszcze nie widziano listy), 'seen' = lista widziana.
    // Odoo 19 nie wystawia modelu wyszukiwarki, wi\u0119c filtr dzia\u0142a jak "Wydanie": domena dopisywana do zapyta\u0144 stock.quant
    // (injectQvDomain, wo\u0142ane z injectIssueDomain) + atrapa fasety "Miejsce: kwarantanna" bez przycisku usuwania.
    const QV_KEY = 'odooPro.qv';
    const QV_MENU_XMLID = 'stock.menu_action_inventory_tree';
    const QV_TITLE = 'Kwarantanna';
    const QV_ROOTS = /^(Magazyn fizyczny|Kwarantanna)$/;
    const QV_CLAUSES = [['location_id.complete_name', 'ilike', 'kwarantanna'], ['quantity', '>', 0]];
    const QV_METHODS = ['search_read', 'web_search_read', 'search_count', 'read_group', 'web_read_group', 'formatted_read_group', 'search', 'search_fetch'];
    let qvSelfClick = false;
    let qvSortHandled = false; // domy\u015blne sortowanie po dacie przyj\u0119cia ustawiamy raz na wej\u015bcie w widok

    // Widok Magazynu fizycznego (arch listy stock.quant z polem inventory_quantity) dostaje kolumn\u0119 "Data przyj\u0119cia"
    // (stock.quant.in_date). Dodajemy j\u0105 ZAWSZE (cache widok\u00f3w Odoo jest wsp\u00f3lny dla zwyk\u0142ego Magazynu fizycznego i
    // Kwarantanny), a poza Kwarantann\u0105 chowa j\u0105 CSS. Metadane pola klonujemy z expiration_date (te\u017c datetime).
    function patchQvArch(arch, models) {
        const m = arch.match(/<(?:list|tree)\b[^>]*>/);
        if (!m || !/inventory_report_list/.test(m[0])) return arch;
        if (!/<field\b[^>]*\bname="inventory_quantity"/.test(arch)) return arch;
        ensureQvInDateMeta(models);
        if (/\bname="in_date"/.test(arch)) return arch;
        const tag = '<field name="in_date" string="Data przyj\u0119cia" widget="date" readonly="1"/>';
        let out = arch;
        // pierwsza kolumna listy: przed pierwszym polem
        const first = /<field\b/;
        if (first.test(out)) out = out.replace(first, (x) => tag + x);
        else out = out.replace(/<\/(list|tree)>\s*$/, (x) => tag + x);
        ensureQvInDateMeta(models);
        return out;
    }
    // Metadane pola in_date w odpowiedzi get_views (potrzebne i li\u015bcie, i wyszukiwarce) - klon z expiration_date
    function ensureQvInDateMeta(models) {
        const q = models && models['stock.quant'];
        if (q && !q.in_date) {
            const base = q.expiration_date || {};
            q.in_date = Object.assign({ searchable: true, store: true, groupable: true }, base, {
                name: 'in_date',
                string: 'Data przyj\u0119cia',
                type: 'datetime',
                readonly: true,
                required: false,
                sortable: true,
                store: true,
                groupable: true,
                depends: [],
            });
            delete q.in_date.help;
        }
    }

    // Wyszukiwarka Magazynu fizycznego: opcja "Szukaj Data przyj\u0119cia" zaraz po "Produkt" (kolejno\u015b\u0107 podpowiedzi = kolejno\u015b\u0107 p\u00f3l w arch).
    // To prawdziwe pole stock.quant.in_date (datetime) - bez w\u0142asnych, wirtualnych p\u00f3l (Odoo ich nie zachowuje w cache widok\u00f3w:
    // "Unknown field"). Odoo potrafi wys\u0142a\u0107 dla niego domen\u0119, kt\u00f3ra nic nie znajduje ("=" na dok\u0142adnej godzinie albo ilike na
    // surowym tek\u015bcie "28.10"), wi\u0119c qvRewriteInDate (przed wys\u0142aniem zapytania) zamienia takie warunki na zakres dnia.
    // Dodawana zawsze (wsp\u00f3lny cache widok\u00f3w), poza Kwarantann\u0105 chowa j\u0105 qvHideInDateSearch.
    function patchQvSearchArch(arch, models) {
        if (!/^\s*<search\b/.test(arch)) return arch;
        if (!/<field\b[^>]*\bname="product_id"/.test(arch) || !/<field\b[^>]*\bname="location_id"/.test(arch)) return arch;
        ensureQvInDateMeta(models);
        if (/\bname="in_date"/.test(arch)) return arch;
        const tag = '<field name="in_date" string="Data przyj\u0119cia"/>';
        const prod = /<field\b[^>]*\bname="product_id"[^>]*\/>/;
        if (prod.test(arch)) return arch.replace(prod, (x) => x + tag);
        return arch.replace(/<search\b[^>]*>/, (x) => x + tag);
    }

    // "28.10" / "28.10.2026" / "28.10.26" / "28/10" / "2026-10-28" / "10.2026" -> [pocz\u0105tek, koniec) w czasie lokalnym
    function qvParseDateQuery(v) {
        const t = String(v || '').trim();
        let d, mo, y, m;
        if ((m = t.match(/^(\d{4})[-./](\d{1,2})[-./](\d{1,2})$/))) { y = +m[1]; mo = +m[2]; d = +m[3]; }
        else if ((m = t.match(/^(\d{1,2})[-./](\d{1,2})(?:[-./](\d{2}|\d{4}))?$/))) {
            d = +m[1]; mo = +m[2];
            y = m[3] ? (m[3].length === 2 ? 2000 + +m[3] : +m[3]) : new Date().getFullYear();
        } else if ((m = t.match(/^(\d{1,2})[-./](\d{4})$/))) { // sam miesi\u0105c
            if (+m[1] < 1 || +m[1] > 12) return null;
            return [new Date(+m[2], +m[1] - 1, 1), new Date(+m[2], +m[1], 1)];
        } else return null;
        if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
        const a = new Date(y, mo - 1, d);
        if (a.getMonth() !== mo - 1) return null; // np. 31.02
        return [a, new Date(y, mo - 1, d + 1)];
    }

    function qvUtcStr(dt) {
        const p = (n) => String(n).padStart(2, '0');
        return dt.getUTCFullYear() + '-' + p(dt.getUTCMonth() + 1) + '-' + p(dt.getUTCDate()) + ' ' +
            p(dt.getUTCHours()) + ':' + p(dt.getUTCMinutes()) + ':' + p(dt.getUTCSeconds());
    }

    // zakres [od, do) dla warunku na in_date, albo null gdy warunku nie ruszamy
    function qvInDateRange(op, val) {
        if (typeof val !== 'string') return null;
        if (op === 'ilike' || op === 'like' || op === '=ilike') return qvParseDateQuery(val.replace(/%/g, ''));
        if (op !== '=') return null;
        let m = val.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (m) return [new Date(+m[1], +m[2] - 1, +m[3]), new Date(+m[1], +m[2] - 1, +m[3] + 1)]; // sama data = dzie\u0144 lokalny
        m = val.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
        if (m) {
            const t = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
            return [new Date(t), new Date(t + 86400000)]; // dok\u0142adny moment nigdy nie pasuje - bierzemy 24 h od niego
        }
        return null;
    }

    function qvRewriteDomainNode(node, log) {
        if (!Array.isArray(node)) return node;
        const out = [];
        for (const it of node) {
            if (Array.isArray(it) && it.length === 3 && it[0] === 'in_date') {
                log.push(JSON.stringify(it));
                const r = qvInDateRange(it[1], it[2]);
                if (r) out.push('&', ['in_date', '>=', qvUtcStr(r[0])], ['in_date', '<', qvUtcStr(r[1])]);
                else out.push(it);
            } else {
                out.push(qvRewriteDomainNode(it, log));
            }
        }
        return out;
    }

    // wo\u0142ane z injectIssueDomain: poprawia warunki wyszukiwarki na in_date (zakres dnia)
    function qvRewriteInDate(bodyText) {
        if (typeof bodyText !== 'string' || !bodyText.includes('"in_date"') || !bodyText.includes('stock.quant')) return bodyText;
        let data;
        try {
            data = JSON.parse(bodyText);
        } catch (e) {
            return bodyText;
        }
        const p = data && data.params;
        if (!p || p.model !== 'stock.quant' || !QV_METHODS.includes(p.method)) return bodyText;
        const log = [];
        const args = qvRewriteDomainNode(p.args, log);
        const kw = {};
        if (p.kwargs && typeof p.kwargs === 'object') {
            for (const k of Object.keys(p.kwargs)) kw[k] = Array.isArray(p.kwargs[k]) ? qvRewriteDomainNode(p.kwargs[k], log) : p.kwargs[k];
        }
        if (!log.length) return bodyText;
        console.info('[Odoo Pro] in_date w domenie:', log.join(' '));
        p.args = args;
        p.kwargs = kw;
        return JSON.stringify(data);
    }

    // poza Kwarantann\u0105 podpowied\u017a "Data przyj\u0119cia" w wyszukiwarce Magazynu fizycznego jest schowana
    function qvHideInDateSearch() {
        const menu = document.querySelector('.o_searchview_autocomplete');
        if (!menu || !document.querySelector('.o_inventory_report_list_view')) return;
        const qv = document.body.classList.contains('o_pro_qv');
        menu.querySelectorAll(':scope > .o-dropdown-item').forEach((item) => {
            const b = item.querySelector('a:not(.o_expand) > b');
            if (!b || b.textContent.trim() !== 'Data przyj\u0119cia') return;
            const hide = !qv;
            if (item.classList.contains('o_pro_qv_nosearch') !== hide) item.classList.toggle('o_pro_qv_nosearch', hide);
        });
    }

    // kom\u00f3rki ilo\u015bci (Na stanie / Przeliczone / R\u00f3\u017cnica) - tylko te s\u0105 zablokowane
    const QV_LOCKED_CELLS =
        '.o_inventory_report_list_view td[name="quantity"], .o_inventory_report_list_view td[name="inventory_quantity"], ' +
        '.o_inventory_report_list_view td[name="inventory_quantity_auto_apply"], .o_inventory_report_list_view td[name="inventory_diff_quantity"]';

    function qvValue() {
        try {
            return sessionStorage.getItem(QV_KEY);
        } catch (e) {
            return null;
        }
    }

    function qvSet(v) {
        try {
            if (v) sessionStorage.setItem(QV_KEY, v);
            else sessionStorage.removeItem(QV_KEY);
        } catch (e) { /* brak storage - tryb nie zadzia\u0142a */ }
    }

    function qvOff() {
        qvSet(null);
        document.body.classList.remove('o_pro_qv', 'o_pro_qv_ready');
        qvSortHandled = false;
        document.querySelectorAll('.o_pro_qv_facet').forEach((f) => f.remove());
    }

    function injectQvDomain(bodyText) {
        if (typeof bodyText !== 'string' || !qvValue() || !bodyText.includes('stock.quant')) return bodyText;
        let data;
        try {
            data = JSON.parse(bodyText);
        } catch (e) {
            return bodyText;
        }
        const p = data && data.params;
        if (!p || p.model !== 'stock.quant' || !QV_METHODS.includes(p.method)) return bodyText;
        const args = Array.isArray(p.args) ? p.args : [];
        const kw = p.kwargs && typeof p.kwargs === 'object' ? p.kwargs : {};
        if (Array.isArray(kw.domain)) {
            kw.domain = [...kw.domain, ...QV_CLAUSES];
        } else if (Array.isArray(args[0])) {
            args[0] = [...args[0], ...QV_CLAUSES];
        } else if (args.length === 0 && !('domain' in kw)) {
            kw.domain = [...QV_CLAUSES];
        } else {
            return bodyText;
        }
        p.args = args;
        p.kwargs = kw;
        return JSON.stringify(data);
    }

    function qvRenameText(root, from, to) {
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        let n;
        while ((n = w.nextNode())) {
            if (n.nodeValue.trim() === from) n.nodeValue = n.nodeValue.replace(from, to);
        }
    }

    // pozycja "Kwarantanna" obok "Magazyn fizyczny" (menu Operacje na desktopie i w menu mobilnym)
    function scanQuarantineTab() {
        document.querySelectorAll('[data-menu-xmlid="' + QV_MENU_XMLID + '"]').forEach((el) => {
            if (el.closest('.o_pro_qv_item')) return;
            const unit = el.closest('li') || el;
            const next = unit.nextElementSibling;
            if (next && next.classList.contains('o_pro_qv_item')) return;
            const clone = unit.cloneNode(true);
            clone.classList.add('o_pro_qv_item');
            clone.classList.remove('focus');
            [clone, ...clone.querySelectorAll('*')].forEach((n) => {
                n.removeAttribute('data-menu-xmlid');
                n.removeAttribute('data-section');
                n.removeAttribute('id');
                if (n.hasAttribute('href')) n.setAttribute('href', '#');
                if (n.hasAttribute('aria-selected')) n.setAttribute('aria-selected', 'false');
            });
            qvRenameText(clone, 'Magazyn fizyczny', QV_TITLE);
            unit.after(clone);
        });
    }

    function openQuarantineTab(item) {
        const sel = '[data-menu-xmlid="' + QV_MENU_XMLID + '"]:not(.o_pro_qv_item)';
        const orig = (item.parentElement && item.parentElement.querySelector(sel)) || document.querySelector(sel);
        if (!orig) {
            window.alert('Nie znaleziono pozycji "Magazyn fizyczny" w menu.');
            return;
        }
        qvSet(String(Date.now()));
        document.body.classList.add('o_pro_qv');
        document.body.classList.remove('o_pro_qv_ready');
        qvSortHandled = false;
        qvSelfClick = true;
        try {
            orig.click(); // Odoo samo przechodzi do akcji i zamyka menu
        } finally {
            qvSelfClick = false;
        }
    }

    function qvRootOk(list) {
        const first = list.querySelector('.o_control_panel .o_breadcrumb .breadcrumb-item');
        const last = list.querySelector('.o_control_panel .o_last_breadcrumb_item span');
        const t = (first || last || {}).textContent;
        if (!t || !t.trim()) return null; // pasek jeszcze si\u0119 nie wyrenderowa\u0142 - nie wiadomo
        return QV_ROOTS.test(t.trim());
    }

    function renderQvFacet(list) {
        const container = list.querySelector('.o_searchview_input_container');
        if (!container) return;
        let facet = container.querySelector('.o_pro_qv_facet');
        if (facet) return;
        if (!canInsertIssueFacet()) return;
        facet = document.createElement('div');
        facet.className =
            'o_searchview_facet o_pro_qv_facet position-relative d-inline-flex align-items-stretch rounded-2 bg-200 text-nowrap mw-100';
        facet.setAttribute('role', 'listitem');
        facet.setAttribute('aria-label', 'Miejsce');
        const label = document.createElement('div');
        label.className = 'o_searchview_facet_label position-relative rounded-start-2 px-1 rounded-end-0 p-0 btn btn-primary';
        const small = document.createElement('small');
        small.className = 'px-1';
        small.textContent = 'Miejsce';
        label.appendChild(small);
        const values = document.createElement('div');
        values.className = 'o_facet_values position-relative d-flex flex-wrap align-items-center px-2 rounded-end-2 text-wrap overflow-hidden';
        const val = document.createElement('small');
        val.className = 'o_facet_value text-truncate';
        val.title = 'kwarantanna';
        val.textContent = 'kwarantanna';
        values.appendChild(val);
        facet.append(label, values);
        container.insertBefore(facet, container.firstChild);
    }

    // domy\u015blnie lista idzie po dacie przyj\u0119cia rosn\u0105co (najstarsze na g\u00f3rze): klikamy nag\u0142\u00f3wek raz na wej\u015bcie w widok
    function qvSortReady(list) {
        if (qvSortHandled) return true;
        const th = list.querySelector('thead th.o_column_sortable[data-name="in_date"]');
        if (!th || th.classList.contains('table-active')) {
            qvSortHandled = true;
            return true;
        }
        const st = list.__qvSort || (list.__qvSort = { last: 0, tries: 0, t: Date.now() });
        const now = Date.now();
        if (st.tries >= 3 || now - st.t > 3000) {
            qvSortHandled = true;
            return true;
        }
        if (now - st.last >= 700) {
            st.last = now;
            st.tries++;
            th.click();
        }
        return false;
    }

    // Kwarantanna: ukryte kolumny (po etykiecie nag\u0142\u00f3wka - nazwy p\u00f3l mog\u0105 by\u0107 w\u0142asne)
    const QV_HIDE_LABELS = new Set(['zaplanowane', 'u\u017cytkownik', 'cena partii', 'warto\u015b\u0107']);
    const QV_HIDE_NAMES = new Set(['inventory_date', 'user_id', 'value']);

    function qvHideColumns(list) {
        const ths = [...list.querySelectorAll('thead th')];
        ths.forEach((th, idx) => {
            const name = th.getAttribute('data-name') || '';
            const label = th.textContent.trim().toLowerCase();
            if (!QV_HIDE_NAMES.has(name) && !QV_HIDE_LABELS.has(label)) return;
            if (!th.classList.contains('o_pro_qv_hidecol')) th.classList.add('o_pro_qv_hidecol');
            list.querySelectorAll('tbody > tr.o_data_row, tfoot > tr').forEach((tr) => {
                const td = name ? tr.querySelector(`td[name="${name}"]`) : tr.children[idx];
                if (td && !td.classList.contains('o_pro_qv_hidecol')) td.classList.add('o_pro_qv_hidecol');
            });
        });
    }

    // "WH/Zapasy (k)/S (k)/S-4-7-4 (kwarantanna)" -> "S-4-7-4 (k)"
    const QV_LOC_RE = /^(?:.*\/)?([^/]+?)\s*\(kwarantanna\)\s*$/i;

    function qvShortLocations(list) {
        list.querySelectorAll('tbody td[name="location_id"]').forEach((td) => {
            const w = document.createTreeWalker(td, NodeFilter.SHOW_TEXT);
            let n;
            while ((n = w.nextNode())) {
                const m = n.nodeValue.trim().match(QV_LOC_RE);
                if (!m) continue;
                if (!td.title) td.title = n.nodeValue.trim();
                if (!td.dataset.proFullLoc) td.dataset.proFullLoc = n.nodeValue.trim();
                n.nodeValue = m[1] + ' (k)';
            }
        });
    }

    function scanQuarantineView() {
        qvHideInDateSearch();
        const on = qvValue();
        if (!on) {
            if (document.body.classList.contains('o_pro_qv')) qvOff();
            return;
        }
        // tryb w\u0142\u0105czony od razu (klik w zak\u0142adk\u0119 / F5): style chowaj\u0105 pasek i list\u0119, zanim pojawi si\u0119 widok kwarantanny
        if (!document.body.classList.contains('o_pro_qv')) document.body.classList.add('o_pro_qv');
        const list = document.querySelector('.o_list_view.o_inventory_report_list_view');
        const rendered = !!(list && list.querySelector('thead th[data-name]'));
        const isPhys = !!(list && list.querySelector('th[data-name="inventory_quantity"]'));
        const rootOk = isPhys ? qvRootOk(list) : false;
        if (isPhys && rootOk) {
            if (on !== 'seen') qvSet('seen');
            renderQvFacet(list);
            qvHideColumns(list);
            qvShortLocations(list);
            if (qvSortReady(list)) {
                if (!document.body.classList.contains('o_pro_qv_ready')) document.body.classList.add('o_pro_qv_ready');
            } else {
                setTimeout(scanQuarantineView, 800); // sortowanie jeszcze si\u0119 ustawia - lista zostaje ukryta
            }
            const last = list.querySelector('.o_control_panel .o_last_breadcrumb_item span');
            if (last) qvRenameText(last, 'Magazyn fizyczny', QV_TITLE);
            // menu Akcje: zostaje tylko "Zwolnij z kwarantanny"
            document.querySelectorAll('.o-dropdown--menu').forEach((menu) => {
                if (!menu.querySelector('.o_pro_rq_item')) return;
                Array.from(menu.children).forEach((c) => {
                    if (!c.classList.contains('o_pro_rq_item') && !c.classList.contains('o_pro_hidden')) c.classList.add('o_pro_hidden');
                });
            });
            return;
        }
        if (isPhys && rootOk === null) return; // pasek jeszcze si\u0119 renderuje
        if (on !== 'seen') {
            if (Date.now() - Number(on) > 10000) qvOff(); // nie doszli\u015bmy do listy - porzucamy tryb
        } else if (rendered) {
            qvOff(); // wyrenderowana lista stan\u00f3w, ale to nie nasz widok (np. Strefy magazynowe) - koniec trybu
        }
    }

    document.addEventListener(
        'click',
        (ev) => {
            const t = ev.target;
            if (!t || !t.closest) return;
            const item = t.closest('.o_pro_qv_item');
            if (item) {
                ev.preventDefault();
                ev.stopPropagation();
                ev.stopImmediatePropagation();
                openQuarantineTab(item);
                return;
            }
            const mi = !qvSelfClick && t.closest('[data-menu-xmlid]');
            if (mi) {
                // przycisk rozwijaj\u0105cy menu (np. "Operacje") niczego nie otwiera - tryb zostaje; ko\u0144czy go dopiero wyb\u00f3r pozycji
                if (mi.matches('button, .dropdown-toggle')) return;
                if (qvValue()) qvOff(); // przej\u015bcie do innego menu ko\u0144czy tryb
                return;
            }
            // brak edycji ilo\u015bci na stanie: klik w te kom\u00f3rki (te\u017c w pole w wierszu w edycji) tylko zaznacza wiersz;
            // reszta kom\u00f3rek i linki dzia\u0142aj\u0105 normalnie
            if (!document.body.classList.contains('o_pro_qv')) return;
            const td = t.closest(QV_LOCKED_CELLS);
            if (!td || t.closest('.o_list_record_selector')) return;
            ev.preventDefault();
            ev.stopPropagation();
            ev.stopImmediatePropagation();
            const cb = td.closest('tr') && td.closest('tr').querySelector('.o_list_record_selector input[type="checkbox"]');
            if (cb && !t.closest('input')) cb.click();
        },
        true
    );

    document.addEventListener(
        'keydown',
        (ev) => {
            if (!document.body.classList.contains('o_pro_qv')) return;
            const t = ev.target;
            if (!t || !t.closest || !t.closest(QV_LOCKED_CELLS)) return;
            if (ev.key === 'Tab' || ev.key === 'Escape') return;
            ev.preventDefault();
            ev.stopPropagation();
            ev.stopImmediatePropagation();
        },
        true
    );

    // pole ilo\u015bci w wierszu w edycji nie dostaje fokusu
    document.addEventListener(
        'focusin',
        (ev) => {
            if (!document.body.classList.contains('o_pro_qv')) return;
            const t = ev.target;
            if (t && t.closest && t.tagName === 'INPUT' && t.closest(QV_LOCKED_CELLS)) t.blur();
        },
        true
    );

    // ---- Okno relokacji (stock.quant -> "Przenie\u015b", przycisk action_relocate_quants) ----
    // Pole "Do lokalizacji" pokazuje tylko: WH/ (najpierw WH/Zapasy, potem reszta WH), WH kwarantanna, NAW/, BAZ/ - w tej kolejno\u015bci.
    // Gdy przenoszone s\u0105 same opakowania (kategoria "... / Opakowania") - wy\u0142\u0105cznie O/.
    // Filtr idzie do serwera (domena w zapytaniu name_search, limit podniesiony do RELOC_LIMIT - relocInject z injectIssueDomain),
    // a kolejno\u015b\u0107 ustawia relocReorder (z patchPayload). Rodzaj surowca (opakowanie / nie) ustala scanRelocate po
    // produktach z okna lub z zaznaczonych wierszy listy; do czasu ustalenia obowi\u0105zuje zestaw dla surowc\u00f3w.
    const RELOC_METHODS = new Set(['web_name_search', 'name_search']);
    const RELOC_LIMIT = 500;
    const relocState = { key: '', pack: null };

    function relocDialogOpen() {
        return !!document.querySelector('.o_dialog button[name="action_relocate_quants"]');
    }

    function relocDomain() {
        if (relocState.pack === true) return [['complete_name', '=ilike', 'O/%']];
        return ['|', '|', ['complete_name', '=ilike', 'WH/%'], ['complete_name', '=ilike', 'NAW/%'], ['complete_name', '=ilike', 'BAZ/%']];
    }

    function relocInject(bodyText) {
        if (typeof bodyText !== 'string' || !bodyText.includes('stock.location')) return bodyText;
        if (!relocDialogOpen()) return bodyText;
        let data;
        try {
            data = JSON.parse(bodyText);
        } catch (e) {
            return bodyText;
        }
        const p = data && data.params;
        if (!p || p.model !== 'stock.location' || !RELOC_METHODS.has(p.method)) return bodyText;
        const kw = p.kwargs && typeof p.kwargs === 'object' ? p.kwargs : (p.kwargs = {});
        if (kw.__proReloc) return bodyText;
        const dkey = p.method === 'web_name_search' ? 'domain' : 'args';
        const cur = Array.isArray(kw[dkey]) ? kw[dkey] : [];
        kw[dkey] = cur.concat(relocDomain());
        kw.limit = RELOC_LIMIT;
        p.kwargs = kw;
        return JSON.stringify(data);
    }

    // 0: WH/Zapasy, 1: pozosta\u0142e WH/, 2: WH kwarantanna, 3: NAW/, 4: BAZ/, 9: reszta (ukrywana)
    function relocRank(name) {
        const n = String(name || '').trim();
        if (relocState.pack === true) return n.startsWith('O/') ? 0 : 9;
        if (n.startsWith('WH/')) {
            if (/\(k\)|kwarantanna/i.test(n)) return 2;
            return n === 'WH/Zapasy' ? 0 : 1;
        }
        if (n.startsWith('NAW/')) return 3;
        if (n.startsWith('BAZ/')) return 4;
        return 9;
    }

    // data z ko\u0144ca nazwy (NAW/Zapasy/02.12.2026 albo samo 02.12.2026) jako rrrrmmdd; 0 = brak daty
    function relocDateKey(name) {
        const m = String(name || '').trim().match(/(\d{2})\.(\d{2})\.(\d{4})$/);
        return m ? +(m[3] + m[2] + m[1]) : 0;
    }

    function relocReorder(text) {
        if (typeof text !== 'string' || !text.includes('"result"') || !relocDialogOpen()) return text;
        let data;
        try {
            data = JSON.parse(text);
        } catch (e) {
            return text;
        }
        const r = data && data.result;
        const list = Array.isArray(r) ? r : r && Array.isArray(r.records) ? r.records : null;
        if (!list || !list.length) return text;
        const nameOf = (it) =>
            Array.isArray(it) ? String(it[1] || '') : String((it && (it.display_name || it.complete_name || it.name)) || '');
        // okno "Wyszukaj wi\u0119cej...": same daty (nazwy kafelk\u00f3w nawa\u017calni) - od najnowszej
        if (list.every((it) => /^\d{2}\.\d{2}\.\d{4}$/.test(nameOf(it).trim()))) {
            const byDate = list.map((it, i) => [relocDateKey(nameOf(it)), i, it]).sort((x, y) => y[0] - x[0] || x[1] - y[1]).map((x) => x[2]);
            if (byDate.every((it, i) => it === list[i])) return text;
            if (Array.isArray(r)) data.result = byDate;
            else r.records = byDate;
            return JSON.stringify(data);
        }
        // to musi by\u0107 lista lokalizacji (nazwy w stylu "XX/..."), inaczej nie ruszamy odpowiedzi
        if (!list.every((it) => /^[A-Za-z0-9]{1,6}\//.test(nameOf(it).trim()))) return text;
        const sorted = list
            .map((it, i) => [relocRank(nameOf(it)), i, it, relocDateKey(nameOf(it))])
            .filter((x) => x[0] < 9)
            // NAW: od najnowszej daty (02.12.2026 przed 02.11.2026), NAW/Zapasy bez daty na ko\u0144cu grupy
            .sort((x, y) => x[0] - y[0] || (x[0] === 3 ? y[3] - x[3] : 0) || x[1] - y[1])
            .map((x) => x[2]);
        if (sorted.length === list.length && sorted.every((it, i) => it === list[i])) return text;
        if (Array.isArray(r)) data.result = sorted;
        else r.records = sorted;
        return JSON.stringify(data);
    }

    // ustala, czy przenoszone s\u0105 same opakowania (kategoria produktu zawiera "Opakowania")
    function scanRelocate() {
        if (!relocDialogOpen()) {
            relocState.key = '';
            relocState.pack = null;
            return;
        }
        const cellsOf = (root) => [...root.querySelectorAll('td[name="product_id"], .o_field_widget[name="product_id"]')];
        let cells = cellsOf(document.querySelector('.o_dialog') || document);
        if (!cells.length) {
            // wiersze zaznaczone na li\u015bcie pod oknem
            cells = [...document.querySelectorAll('.o_list_renderer .o_data_row')]
                .filter((tr) => tr.querySelector('.o_list_record_selector input:checked'))
                .flatMap((tr) => cellsOf(tr));
        }
        const texts = [...new Set(cells.map((c) => c.textContent.replace(/\s+/g, ' ').trim()).filter(Boolean))].sort();
        const key = texts.join('|');
        if (!key || key === relocState.key) return;
        relocState.key = key;
        relocState.pack = null;
        const codes = [];
        const names = [];
        texts.forEach((t) => {
            const m = t.match(/^\[([^\]]+)\]\s*(.*)$/);
            if (m) codes.push(m[1]);
            else names.push(t);
        });
        const dom = codes.length && names.length ? ['|', ['default_code', 'in', codes], ['name', 'in', names]]
            : codes.length ? [['default_code', 'in', codes]] : [['name', 'in', names]];
        rpcSearchRead('product.product', dom, ['categ_id'], { context: { active_test: false } })
            .then((rows) => {
                if (relocState.key !== key) return;
                relocState.pack = rows.length > 0 && rows.every((r) => r.categ_id && /opakowania/i.test(String(r.categ_id[1])));
            })
            .catch((e) => console.warn('[Odoo Pro] relokacja: nie uda\u0142o si\u0119 ustali\u0107 kategorii produkt\u00f3w', e));
    }

    // Wsz\u0119dzie, gdzie wybiera si\u0119 lokalizacj\u0119 (np. "Przechowuj w", okna szczeg\u00f3\u0142\u00f3w): lokalizacje nawa\u017calni z dat\u0105 w nazwie
    // (NAW/Zapasy/02.12.2026) od najnowszej. Przestawiamy tylko pozycje z dat\u0105 mi\u0119dzy ich w\u0142asnymi miejscami - reszta listy zostaje.
    function relocDatesDesc(text) {
        if (typeof text !== 'string' || !text.includes('"result"') || !/\d{2}\.\d{2}\.\d{4}/.test(text)) return text;
        let data;
        try {
            data = JSON.parse(text);
        } catch (e) {
            return text;
        }
        const r = data && data.result;
        const list = Array.isArray(r) ? r : r && Array.isArray(r.records) ? r.records : null;
        if (!list || list.length < 2) return text;
        const nameOf = (it) =>
            Array.isArray(it) ? String(it[1] || '') : String((it && (it.display_name || it.complete_name || it.name)) || '');
        const names = list.map((it) => nameOf(it).trim());
        if (!names.every((n) => /^[A-Za-z0-9]{1,6}\//.test(n) || /^\d{2}\.\d{2}\.\d{4}$/.test(n))) return text;
        const slots = [];
        names.forEach((n, i) => {
            if (/^(NAW\/Zapasy\/)?\d{2}\.\d{2}\.\d{4}$/.test(n)) slots.push(i);
        });
        if (slots.length < 2) return text;
        const sorted = slots
            .map((i) => [relocDateKey(names[i]), i, list[i]])
            .sort((x, y) => y[0] - x[0] || x[1] - y[1])
            .map((x) => x[2]);
        if (sorted.every((it, k) => it === list[slots[k]])) return text;
        const out = list.slice();
        slots.forEach((i, k) => {
            out[i] = sorted[k];
        });
        if (Array.isArray(r)) data.result = out;
        else r.records = out;
        return JSON.stringify(data);
    }

    // ---- Pulpit PERP (ekran startowy, .o_perp_home_menu_grid): skr\u00f3t "Kwarantanna" ----
    // Kafelek to klon kafelka "Magazyn". Klik: z load_web_menus bierzemy akcj\u0119 pozycji "Magazyn fizyczny"
    // (QV_MENU_XMLID, jak w quarantine-view.js), w\u0142\u0105czamy tryb kwarantanny i przechodzimy na /odoo/action-<id>
    // (z pulpitu menu Operacje nie ma w DOM, wi\u0119c nie da si\u0119 klikn\u0105\u0107 orygina\u0142u jak w openQuarantineTab).
    // Logo: tymczasowo ikona aplikacji "Dyskusje". W\u0142asne logo = wpisz data URL w QH_ICON.
    const QH_TITLE = 'Kwarantanna';
    const QH_ICON = null; // np. 'data:image/png;base64,....' - null = ikona Dyskusji
    const QH_ICON_XMLID = 'mail.menu_root_discuss';
    const QH_BASE_XMLID = 'stock.menu_stock_root'; // kafelek, obok kt\u00f3rego (za kt\u00f3rym) wstawiamy skr\u00f3t
    const QH_ICON_CACHE = 'odooPro.qhIcon'; // ikona zapami\u0119tana w localStorage: od drugiego wej\u015bcia jest od razu
    const QH_BLANK = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';
    function qhCachedIcon() {
        try {
            return localStorage.getItem(QH_ICON_CACHE) || null;
        } catch (e) {
            return null;
        }
    }
    let qhIconSrc = QH_ICON || qhCachedIcon();
    let qhIconState = qhIconSrc ? 2 : 0; // 0 = nie szukano, 1 = w toku, 2 = koniec (znaleziona lub nie)
    const qhInfoCache = {};

    function qhActionId(v) {
        if (typeof v === 'number') return v;
        const m = String(v || '').match(/(\d+)\s*$/); // "ir.actions.server,123" -> 123
        return m ? Number(m[1]) : 0;
    }

    function qhIconUrl(d) {
        if (!d || typeof d !== 'string') return null;
        if (/^data:/.test(d)) return d;
        const raw = d.replace(/\s/g, '');
        return (raw.charAt(0) === 'P' ? 'data:image/svg+xml;base64,' : 'data:image/png;base64,') + raw;
    }

    function qhPack(r) {
        return r ? { action: qhActionId(r.action), icon: qhIconUrl(r.web_icon_data), name: r.name } : null;
    }

    // dane pozycji menu po xmlid: { action, icon }; kilka dr\u00f3g, bo wersje Odoo r\u00f3\u017cni\u0105 si\u0119 wystawianymi metodami
    async function qhMenuInfo(xmlid, nameFallback) {
        if (qhInfoCache[xmlid]) return qhInfoCache[xmlid];
        const fields = ['name', 'action', 'web_icon_data'];
        const [mod, name] = xmlid.split('.');
        const ctx = { context: { active_test: false } };
        const errs = [];
        let info = null;
        try { // 1) ir.model.data -> id menu -> odczyt
            const d = await rpcSearchRead('ir.model.data', [['module', '=', mod], ['name', '=', name], ['model', '=', 'ir.ui.menu']], ['res_id'], { limit: 1 });
            if (d && d[0]) info = qhPack((await rpcSearchRead('ir.ui.menu', [['id', '=', d[0].res_id]], fields, Object.assign({ limit: 1 }, ctx)))[0]);
        } catch (e) { errs.push('ir.model.data: ' + e.message); }
        if (!info) {
            try { // 2) check_object_reference
                const ref = await rpcCall('ir.model.data', 'check_object_reference', [mod, name]);
                if (ref && ref[1]) info = qhPack((await rpcSearchRead('ir.ui.menu', [['id', '=', ref[1]]], fields, Object.assign({ limit: 1 }, ctx)))[0]);
            } catch (e) { errs.push('check_object_reference: ' + e.message); }
        }
        if (!info) {
            try { // 3) load_web_menus (jak webclient)
                const menus = await rpcCall('ir.ui.menu', 'load_web_menus', [false]);
                const m = Object.values(menus || {}).find((x) => x && typeof x === 'object' && (x.xmlid === xmlid || x.xml_id === xmlid));
                if (m) info = { action: qhActionId(m.actionID || m.action_id || m.action), icon: qhIconUrl(m.webIconData || m.web_icon_data), name: m.name };
            } catch (e) { errs.push('load_web_menus: ' + e.message); }
        }
        if ((!info || !info.action) && nameFallback) {
            try { // 4) po nazwie pozycji menu (t\u0142umaczonej)
                const r = await rpcSearchRead('ir.ui.menu', [['name', '=', nameFallback], ['action', '!=', false]], fields, Object.assign({ limit: 5 }, ctx));
                const hit = (r || []).find((x) => /^ir\.actions\./.test(String(x.action)));
                if (hit) info = qhPack(hit);
            } catch (e) { errs.push('po nazwie: ' + e.message); }
        }
        if (!info || (!info.action && !info.icon)) {
            console.warn('[Odoo Pro] Kwarantanna: nie znaleziono menu ' + xmlid, errs);
            return null;
        }
        qhInfoCache[xmlid] = info;
        return info;
    }

    function qhApplyIcon() {
        if (!qhIconSrc) return;
        document.querySelectorAll('.o_pro_qh_tile img, .o_pro_qh_row .o_perp_manage_apps_icon').forEach((img) => {
            if (img.getAttribute('src') !== qhIconSrc) img.setAttribute('src', qhIconSrc);
            img.classList.remove('o_pro_qh_noicon');
        });
    }

    function qhCacheIcon() {
        try {
            if (qhIconSrc && !QH_ICON) localStorage.setItem(QH_ICON_CACHE, qhIconSrc);
        } catch (e) { /* brak miejsca - ikona pobierze si\u0119 przy nast\u0119pnym wej\u015bciu */ }
    }

    function qhEnsureIcon() {
        if (qhIconState) return;
        const same = document.querySelector('.o_perp_home_menu_item[data-app-xmlid="' + QH_ICON_XMLID + '"] img');
        if (same && same.getAttribute('src')) {
            qhIconSrc = same.getAttribute('src');
            qhIconState = 2;
            qhCacheIcon();
            return;
        }
        qhIconState = 1;
        qhMenuInfo(QH_ICON_XMLID, 'Dyskusje')
            .then((info) => {
                qhIconSrc = info && info.icon;
                qhCacheIcon();
                qhApplyIcon();
            })
            .finally(() => {
                qhIconState = 2;
            });
    }

    // ---- stan skr\u00f3tu: jak reszta aplikacji (Zarz\u0105dzaj aplikacjami: Pulpit / Dok / Ukryj) ----
    // Natywne okno nie zna naszego skr\u00f3tu, wi\u0119c dopisujemy do niego w\u0142asny wiersz (klon wiersza aplikacji)
    // i trzymamy stan w localStorage: { desk: na pulpicie, dock: w doku, hidden: ukryty }.
    const QH_STATE_KEY = 'odooPro.qhState';
    function qhState() {
        let st = {};
        try { st = JSON.parse(localStorage.getItem(QH_STATE_KEY) || '{}') || {}; } catch (e) { st = {}; }
        return { desk: st.desk !== false, dock: st.dock === true, hidden: st.hidden === true };
    }
    function qhSetState(patch) {
        const st = Object.assign(qhState(), patch);
        try { localStorage.setItem(QH_STATE_KEY, JSON.stringify(st)); } catch (e) { /* brak miejsca - stan tylko do prze\u0142adowania */ }
        qhRefreshAll();
    }
    function qhRefreshAll() {
        scanQuarantineHome();
    }
    function qhRetitle(root) { // podmienia napis "Magazyn" (z klonowanego kafelka) na nasz tytu\u0142
        const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const nodes = [];
        while (w.nextNode()) nodes.push(w.currentNode);
        nodes.forEach((n) => { if (n.nodeValue.trim()) n.nodeValue = QH_TITLE; });
        [root, ...root.querySelectorAll('*')].forEach((n) => {
            ['title', 'aria-label', 'alt'].forEach((a) => { if (n.hasAttribute(a)) n.setAttribute(a, QH_TITLE); });
        });
    }
    function qhStripIds(tile) {
        [tile, ...tile.querySelectorAll('*')].forEach((n) => {
            n.removeAttribute('data-app-xmlid');
            n.removeAttribute('data-menu-xmlid');
            n.removeAttribute('id');
        });
    }

    // kafelek w doku (je\u015bli dok istnieje): klon kafelka Magazyn spoza siatki pulpitu
    function qhScanDock() {
        const base = Array.from(document.querySelectorAll('[data-app-xmlid="' + QH_BASE_XMLID + '"]')).find(
            (el) => !el.closest('.o_perp_home_menu_grid') && !el.closest('.o_pro_qh_tile') && !el.closest('.modal')
        );
        if (!base || !base.parentElement) return;
        const st = qhState();
        const want = st.dock && !st.hidden;
        const exist = base.parentElement.querySelector(':scope > .o_pro_qh_dock');
        if (!want) {
            if (exist) exist.remove();
            return;
        }
        if (exist) return;
        const tile = base.cloneNode(true);
        tile.classList.add('o_pro_qh_tile', 'o_pro_qh_dock');
        tile.classList.remove('active', 'o_active');
        qhStripIds(tile);
        qhRetitle(tile);
        const img = tile.querySelector('img');
        if (img) img.setAttribute('src', qhIconSrc || QH_BLANK);
        base.after(tile);
        qhApplyIcon();
    }

    // wiersz w oknie "Zarz\u0105dzaj aplikacjami"
    function qhScanManage() {
        const list = document.querySelector('.o_perp_manage_apps_list');
        if (!list) return;
        const st = qhState();
        let row = list.querySelector(':scope > .o_pro_qh_row');
        if (st.hidden) {
            if (row) row.remove();
            return;
        }
        if (!row) {
            const rows = Array.from(list.querySelectorAll(':scope > .o_perp_manage_apps_row'));
            const base = rows.find((r) => {
                const n = r.querySelector('.o_perp_manage_apps_name');
                return n && n.textContent.trim() === 'Magazyn';
            }) || rows[rows.length - 1];
            if (!base) return;
            row = base.cloneNode(true);
            row.classList.add('o_pro_qh_row');
            const name = row.querySelector('.o_perp_manage_apps_name');
            if (name) name.textContent = QH_TITLE;
            const ico = row.querySelector('.o_perp_manage_apps_icon');
            if (ico) ico.setAttribute('src', qhIconSrc || QH_BLANK);
            base.after(row);
            qhApplyIcon();
        }
        const boxes = row.querySelectorAll('input[type="checkbox"]');
        if (boxes[0] && boxes[0].checked !== st.desk) boxes[0].checked = st.desk;
        if (boxes[1] && boxes[1].checked !== st.dock) boxes[1].checked = st.dock;
    }

    document.addEventListener(
        'change',
        (ev) => {
            const row = ev.target && ev.target.closest && ev.target.closest('.o_pro_qh_row');
            if (!row) return;
            ev.stopPropagation();
            const boxes = Array.from(row.querySelectorAll('input[type="checkbox"]'));
            const i = boxes.indexOf(ev.target);
            if (i === 0) qhSetState({ desk: ev.target.checked });
            else if (i === 1) qhSetState({ dock: ev.target.checked });
        },
        true
    );

    document.addEventListener(
        'click',
        (ev) => {
            const t = ev.target;
            if (!t || !t.closest) return;
            const trash = t.closest('.o_pro_qh_row .o_perp_trash_btn');
            if (trash) { // Ukryj (bez deinstalacji)
                ev.preventDefault();
                ev.stopPropagation();
                ev.stopImmediatePropagation();
                qhSetState({ hidden: true });
                return;
            }
            const btn = t.closest('.o_perp_manage_apps_toolbar button');
            if (!btn) return; // przyciski zbiorcze natywnego okna: dok\u0142adamy nasz skr\u00f3t do tej samej akcji
            const txt = btn.textContent.trim().toLowerCase();
            if (txt.indexOf('do doku') >= 0) qhSetState({ dock: true, hidden: false });
            else if (txt.indexOf('na pulpit') >= 0) qhSetState({ desk: true, hidden: false });
            else if (txt.indexOf('odkryj') >= 0) qhSetState({ hidden: false });
        },
        true
    );

    function scanQuarantineHome() {
        qhScanManage();
        qhScanDock();
        const grid = document.querySelector('.o_perp_home_menu_grid');
        if (!grid) return;
        qhEnsureIcon();
        const st = qhState();
        const show = st.desk && !st.hidden;
        const have = grid.querySelector(':scope > .o_pro_qh_tile');
        if (have) {
            have.style.display = show ? '' : 'none';
            qhApplyIcon();
            return;
        }
        const items = Array.from(grid.querySelectorAll(':scope > .o_perp_home_menu_item'));
        const base = items.find((b) => b.getAttribute('data-app-xmlid') === QH_BASE_XMLID) || items[items.length - 1];
        if (!base) return;
        const tile = base.cloneNode(true);
        tile.classList.add('o_pro_qh_tile');
        [tile, ...tile.querySelectorAll('*')].forEach((n) => {
            n.removeAttribute('data-app-xmlid');
            n.removeAttribute('data-menu-xmlid');
            n.removeAttribute('id');
        });
        tile.setAttribute('aria-label', QH_TITLE);
        const label = tile.querySelector('.o_perp_home_menu_item_label');
        if (label) label.textContent = QH_TITLE;
        const img = tile.querySelector('img');
        if (img) {
            img.setAttribute('alt', QH_TITLE);
            if (!qhIconSrc) { // ikona jeszcze nieznana: puste miejsce zamiast ikony Magazynu (bez migni\u0119cia z\u0142ego logo)
                img.setAttribute('src', QH_BLANK);
                img.classList.add('o_pro_qh_noicon');
            }
        }
        base.after(tile);
        tile.style.display = show ? '' : 'none';
        qhApplyIcon();
    }

    async function openQuarantineFromHome(tile) {
        if (tile.classList.contains('o_pro_qh_busy')) return;
        tile.classList.add('o_pro_qh_busy');
        try {
            const info = await qhMenuInfo(QV_MENU_XMLID, 'Magazyn fizyczny');
            if (!info || !info.action) throw new Error('brak akcji dla ' + QV_MENU_XMLID);
            // po prze\u0142adowaniu strony widok kwarantanny ma czas na za\u0142adowanie (limit 10 s liczony od zapisanej warto\u015bci)
            qvSet(String(Date.now() + 20000));
            qvSortHandled = false;
            window.location.assign('/odoo/action-' + info.action);
        } catch (e) {
            console.warn('[Odoo Pro] Kwarantanna z pulpitu:', e);
            window.alert('Nie uda\u0142o si\u0119 otworzy\u0107 Kwarantanny (nie znaleziono akcji "Magazyn fizyczny"). Szczeg\u00f3\u0142y w konsoli (F12).');
            tile.classList.remove('o_pro_qh_busy');
        }
    }

    document.addEventListener(
        'click',
        (ev) => {
            const t = ev.target;
            const tile = t && t.closest && t.closest('.o_pro_qh_tile');
            if (!tile) return;
            ev.preventDefault();
            ev.stopPropagation();
            ev.stopImmediatePropagation();
            openQuarantineFromHome(tile);
        },
        true
    );

    qhEnsureIcon(); // pobranie ikony od razu przy starcie skryptu, zanim pulpit si\u0119 wyrenderuje

    function scan() {
        scanSidebarCategories();
        ensureSidebarCloseButton();
        renameNavbarScanner();
        productFirstInSearch();
        redirectProductToQuants();
        watchMoveDialog();
        ensureDefaultFavorite();
        keepX2ManySort();
        scanQuantSort();
        scanMoveDialogs();
        scanMaxButtons();
        prefetchLotExpirations();
        scanSelectDialogs();
        document.querySelectorAll('.o_pager_counter').forEach(handlePager);
        document.querySelectorAll(SCOPE_SELECTOR).forEach(scheduleReadyIfNoPager);
        scanCollapsibles();
        scanChatterImages();
        scanPickFrom();
        scanMobileList();
        scanDesktopLines();
        scanLotSort();
        fixModalTables();
        fixInventoryFooter();
        fixMoveLineDialog();
        stripProductCode();
        formatExpirationDates();
        filterStockDashboard();
        scanInternalKanban();
        scanClearPackage();
        scanReleaseQuarantine();
        scanStockUpdate();
        scanQuarantineTab();
        scanQuarantineView();
        scanQuarantineHome();
        scanRelocate();
        scanHidePutInPack();
        scanIssueRawFilter();
        scanDialogLotsPanel();
        scanImportButton();
        scanRecipeImport();
    }

    function start() {
        // Scalamy serie mutacji w jedno scan() na klatk\u0119 (rAF - przed malowaniem).
        let scanQueued = false;
        const scheduleScan = () => {
            if (scanQueued) return;
            scanQueued = true;
            requestAnimationFrame(() => {
                scanQueued = false;
                scan();
            });
        };
        prefetchInternalPickings();
        window.addEventListener('resize', mlQueueFit);
        window.addEventListener('orientationchange', mlQueueFit);
        document.addEventListener('click', onProductCardClick, true);
        const observer = new MutationObserver(() => {
            productFirstInSearch(); // synchronicznie (przed malowaniem), \u017ceby podpowiedzi nie "skaka\u0142y"
            // przyciski chattera i "Szczeg\u00f3\u0142y" dodajemy synchronicznie, jeszcze przed pierwszym malowaniem
                scanCollapsibles();
            scanSelectDialogs(); // kolumna z dat\u0105 wa\u017cno\u015bci od razu, bez migni\u0119cia
            renameNavbarScanner(); // synchronicznie, \u017ceby "Skaner Kod\u00f3w Pro" nie mign\u0119\u0142o przed zmian\u0105 nazwy
            ensureSidebarCloseButton();
            formatExpirationDates();
            // lista stan\u00f3w: kod produktu i colspan stopki poprawiamy synchronicznie (przed malowaniem),
            // inaczej po ka\u017cdej zmianie sortowania wiersze na chwil\u0119 "skacz\u0105" (szersza nazwa produktu z kodem)
            stripProductCode();
            fixInventoryFooter();
            filterStockDashboard();
            scanReleaseQuarantine(); // synchronicznie: menu Akcje od razu z pozycj\u0105 kwarantanny
            scanStockUpdate(); // synchronicznie: przycisk obok "Nowe" bez migni\u0119cia
            scanQuarantineTab(); // synchronicznie: pozycja menu bez migni\u0119cia
            scanQuarantineView();
            scanQuarantineHome(); // synchronicznie: skr\u00f3t na pulpicie bez migni\u0119cia
            scanRelocate();
            scanIssueRawFilter(); // synchronicznie: sekcja w Filtrach od razu, bez migni\u0119cia
            scanInternalKanban(); // synchronicznie (przed malowaniem), \u017ceby oryginalny kafelek nie mign\u0105\u0142
            scanMobileList(); // synchronicznie: szkielet listy od razu, dane doci\u0105gaj\u0105 si\u0119 w tle
            scanDesktopLines(); // synchronicznie: pozycje pod wierszami bez migni\u0119cia
            scanHidePutInPack(); // synchronicznie: przycisk nie mignie przed ukryciem
            scanRecipeImport(); // synchronicznie: link pod tabel\u0105 ruch\u00f3w bez migni\u0119cia
            scheduleScan();
        });
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        scan();
    }

    if (document.body) {
        start();
    } else {
        document.addEventListener('DOMContentLoaded', start, { once: true });
    }

})();