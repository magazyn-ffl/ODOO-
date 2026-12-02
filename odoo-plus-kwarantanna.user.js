// ==UserScript==
// @name         Odoo+ Kwarantanna (mini)
// @namespace    violentmonkey
// @version      2.231
// @description  Odoo+ - tylko kwarantanna
// @match        https://staging-fluffy.perp.pl:8443/odoo/*
// @updateURL    https://raw.githubusercontent.com/TWOJ_LOGIN/odoo-plus/main/odoo-plus-kwarantanna.user.js
// @downloadURL  https://raw.githubusercontent.com/TWOJ_LOGIN/odoo-plus/main/odoo-plus-kwarantanna.user.js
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
    function cmpStock(a, b, shortFn) {
        const sl = shortFn || ((x) => x);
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

.o_perp_assistant { display: none !important; }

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

/* Lista stan\u00f3w magazynowych (np. w produkcie): ukryj Opakowanie, Data usuni\u0119cia i W\u0142a\u015bciciela */
.o_inventory_report_list_view th[data-name="owner_id"],
.o_inventory_report_list_view td[name="owner_id"],
.o_inventory_report_list_view th[data-name="package_id"],
.o_inventory_report_list_view td[name="package_id"],
.o_inventory_report_list_view th[data-name="removal_date"],
.o_inventory_report_list_view td[name="removal_date"] {
    display: none !important;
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

    function setReady() {} // stub: tryby ukrywania list z pager-limit nie wchodza do wersji mini
    // Wersja mini: tylko kwarantanna (widok, zwalnianie, skrot na pulpicie / w doku) + uklad tabeli Magazynu fizycznego.
    function scan() {
        formatExpirationDates();
        stripProductCode();
        fixInventoryFooter();
        scanReleaseQuarantine();
        scanQuarantineTab();
        scanQuarantineView();
        scanQuarantineHome();
        scanRelocate();
    }

    function start() {
        let scanQueued = false;
        const scheduleScan = () => {
            if (scanQueued) return;
            scanQueued = true;
            requestAnimationFrame(() => {
                scanQueued = false;
                scan();
            });
        };
        const observer = new MutationObserver(() => {
            formatExpirationDates();
            stripProductCode(); // synchronicznie: bez migniecia kodu produktu
            fixInventoryFooter(); // synchronicznie: colspan stopki po ukryciu kolumn
            scanReleaseQuarantine(); // synchronicznie: menu Akcje od razu z pozycja kwarantanny
            scanQuarantineTab(); // synchronicznie: pozycja menu bez migniecia
            scanQuarantineView();
            scanQuarantineHome(); // synchronicznie: skrot na pulpicie bez migniecia
            scanRelocate();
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
