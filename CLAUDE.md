# HX Web Tool — Agent Guide

Browser port of the firmware repo's `ttool/` (Python Modbus RTU master for the
Hestia NTN Dongle), plus a read-only Bluetooth LE status page for phones in the
field. Same stack and look as `hestia-web-tool`: Vite 7, React 18, TypeScript
strict, Tailwind 3, `@heroicons/react`, `web-serial-polyfill`, flat layout (no
`src/`), dark slate theme, static deploy to GitHub Pages, installable PWA.

Two **separate pages** (Vite multi-page build, `vite.config.ts`), neither
showing the other:

- `./` — `index.html` → `index.tsx` → `App.tsx`: the Modbus tool (the ttool port).
- `./ble/` — `ble/index.html` → `ble.tsx` → `BleApp.tsx`: the Bluetooth status
  page for phones; the device label's QR code points here.

Shared code lands in a common chunk, but the BLE page never imports the
serial transport or the panels, and the tool never imports `bleTransport`.
The old `./#ble` link is redirected to `./ble/` by an inline script in
`index.html` (on load and on `hashchange`). Keep that redirect: printed QR
codes may still carry it.

## Layering — keep it

1. `utils/serialTransport.ts` is the **only** code that touches a `SerialPort`.
   It implements `ByteLink`; the Modbus client depends on that interface, which
   is how `tests/mockLink.ts` replaces the device.
2. `utils/modbusRtu.ts`, `utils/ntnCodec.ts`, `utils/registers.ts`,
   `utils/ops/*` are plain TypeScript: no React, no DOM. Every ttool `cmd_*`
   flow is one async function in `utils/ops/` taking an `OpContext`.
3. `hooks/useGateway.ts` is the only hook with Modbus serial state. The one
   other serial user is `hooks/useConsoleCapture.ts`: a second, read-only
   `SerialTransport` on the gateway's console port (COM17 on the DK), owned
   by the dual-module uplink card and closed when it unmounts. `run(label, op)`
   runs one operation at a time (busy lock + per-transaction mutex in
   `ModbusClient`), logs, and maps errors. Panels call `gw.run(...)` and never
   reach the transport, except the passthrough terminal via `sendRaw` /
   `subscribeRx`.
4. Operations change session facts (unit id, host baud, passthrough, password,
   engmode) through `ctx.session(patch)`, never by poking React state.
5. `utils/bleTransport.ts` is the **second transport** and the only code that
   touches `navigator.bluetooth`. It hands raw characteristic values over;
   `utils/bleStatus.ts` (plain TypeScript, no DOM) decodes them.
   `hooks/useBleStatus.ts` holds the BLE state and is independent of
   `useGateway`: BLE and serial are separate links, and the BLE page must work
   on a phone with no serial port at all. `useBleStatus` lives in `BleApp`,
   `useGateway` in `App`; no page uses both.
6. Nothing read over a link outlives it. `useGateway` bumps `epoch` when the
   port closes (disconnect or lost) and `App` keys `<main>` on it, so every
   panel remounts with fresh state: panels never clear themselves, so keep
   results in panel-local state. Anything lifted above the panels must be
   tagged with the epoch it was read in, like the dashboard. Settings, the
   password and the log survive. `useBleStatus` clears its snapshot on every
   disconnect and drops reads that finish after one; a user disconnect also
   forgets the device (no Reconnect), a lost link keeps it with the error.

## Behaviour parity with ttool

Port ttool's behaviour, do not reinvent it: same response-length rule, same
checks, **no automatic retry**, login before every operation, engineering mode
re-enabled before every gated write, the same waits (0.2 s broadcast
turnaround, 0.3 s after a mode/baud switch, 3 s after a reboot), and the same
read-back verification. Deliberate differences, keep them listed here:

- The response function code must echo the request's (ttool does not check).
- Exception `0x06` (Slave Device Busy) is named (missing from ttool's table).
- A probe that gets a CRC error counts as *occupied* (two stations answering),
  where ttool treats any non-exception error as free.
- Host baud changes close and reopen the same `SerialPort` (Web Serial cannot
  re-time an open port).
- The LoRa quick-command list avoids bare `AT+BISDEV=?` (a ~2.6 KB dump against
  a 512-byte mailbox). It does offer `AT+BISGET=?` (user's call, 2026-10-30)
  although that consumes the module's records, so one read here never reaches
  active mode 2's uplink.

- The dual-module uplink card (`utils/ops/dualUplink.ts`, link tab) has no
  ttool command of its own: it is one "send a pair" step of the firmware
  repo's `ttool/dual_uplink_test.py` (0xC400 = 1 → 0xEA7D free → 0xC550, then
  the same for NTN2, payload per `docs/DUAL_UPLINK_TEST_PLAN.md` 1.4; or, in
  single mode, the same per round through NTN1 or NTN2 only), without
  the script's RRC / AcT checks or its CSV set. It sets `0xC400` back to the
  value it read when it is done, even after a failure. Its record is shown
  with the shared per-upload timeline described below. It can also capture
  the gateway console (`utils/consoleLog.ts`, the console half of the
  script's Tracker): per upload the first `Modbus uplink #N: decoded` line of
  the same module and byte count after its start, then `Sending`, the
  module's `OK` / `OK_sent` / `OK_ERROR` (RX log names the port `NTN`, the
  uplink lines `NTN1`) and the verdict line. Times are each line's own log
  stamp moved onto the PC clock by the smallest `pc - log` seen, the uplinks'
  ACK lines (`ntn_modbus: TX` vs `tDone`) included; lines arrive up to ~0.9 s
  late in bursts (measured), so arrival times are not used. A log-clock jump
  over 5 s starts a new offset. Verified on the DK 2026-12-22 (VPN, NTN1 and
  NTN2 one upload each). It also runs a registration and signal watch
  (`utils/ops/regWatch.ts`): `AT%%XMONITOR` (doubled `%`, sent verbatim) to
  both modules through `0x9C40` / `0x9E40` every N s (default 10,
  `pollEveryS`) in the op's waits only, plus `watchAfterS` (default 60) after
  the last upload. One reply gives registration, PLMN, TAC, cell, AcT, band,
  EARFCN, RSRP (index − 141 dBm, checked against CESQ) and SNR (index − 24 dB,
  Nordic's definition, unverified on this module firmware — keep it labelled
  so). A module that answers XMONITOR with ERROR is asked `AT+CEREG?` for the
  rest of the run; `cesq` (default off) adds `AT+CESQ` for RSRQ. A `0x06`
  (module busy) or no reply is recorded, not failed. Each upload row carries
  its module's latest reading at or before its Host send; the signal is
  drawn by `components/panels/SignalChart.tsx`, one chart per measure (never
  two y-scales), sharing the PC time axis. With the console attached it adds the firmware's own link-monitor
  lines (`ntn_boot: <NTN|NTN2> link: CNWSTA not registered`, RF restart,
  reconnect complete), which come only every 60 s. Each upload row is marked
  when its module had a not-registered span during its flight (to the end of
  its cloud second, else its receipt, else send + 120 s). An OK closing such a
  query's reply is not taken as the uplink's ESOSEND OK.
- The dual-ID cross uplink card (`utils/ops/dualIdUplink.ts`, link tab, after
  the dual-module card) has no ttool command either. It drives **two dongles
  on one bus** by switching `client.unit` per upload (id A → id B per round,
  or one id only), with no `0xC400` and no engineering mode; the IMSI comes
  from `0xEB00`, not `AT+CIMI`, so it works on firmware without `0x9C40`.
  While waiting for a station's `0xEA7D` it also polls every station with an
  uplink in flight and reads that station's `0xF060`/`0xF061` on its first
  Free read (server-ACK / VPN build). Payload size is capped at 450 bytes
  (`DUAL_ID_MAX_PAYLOAD_BYTES`, user's call) and defaults to 239
  (`DUAL_ID_A2_MAX_BYTES`, noted beside the field, not enforced): the A2
  dongles' `0xC550` window refused a fragment at `0xC640` (exception `0x02`,
  2026-12-22). It puts `client.unit` back when done,
  even after a failure, without touching the session's unit id. Built for the
  2026-12 experiment with two old Compal RMM-T1 dongles (ids 1 / 2); the
  user's call is that its results are not evidence about the nRF9151.
- Both uplink test cards keep a record that accumulates across clicks until
  "clear", drawn as a per-upload timeline in send order
  (`components/panels/UplinkTimeline.tsx`, data in
  `utils/ops/uplinkTimeline.ts`, each card's items mapped to `TimelineItem`
  with `who` = `NTN1`/`NTN2` or `ID1`/`ID2`): Host send = before the first fragment, MCU
  received = after the last fragment's ACK, handed to modem = the nRF9151's
  `OK_sent` (it passed the data to its modem; NOT the modem transmitting,
  which is up to the modem and not observable, user's correction
  2026-12-22; never label it "modem sent"), only in the MCU console, so
  filled from the console capture on the dual-module card, blank otherwise,
  cloud received from a pasted cloud forwarding log (`reconcile_cloud.py`'s
  line format), matched by the payload's `<label>-<HHMMSSmmm>-` head, read
  as PC local time and taken as truncated to the second (an assumption), so
  host→cloud is a range over that second (`hostCloudRange()`), its lower end
  raised to handed-to-modem / MCU received, never a bare difference: with
  sub-second TN uplinks a bare difference went negative (2026-12-22);
  pastes add up (an identical line counts once, "clear
  text" empties only the box); CSV download. Only the dual-ID card has the receipt
  (`0xEA7D` Free) marker and result column by itself; the dual-module card
  shows them when the console supplied a verdict.

Register addresses come from the firmware repo's `docs/NTN_MODBUS_SPEC.md`;
when a register changes there, change `utils/registers.ts` and the op that uses
it, and add a test vector if the manual quotes a frame.

The BLE passkey (`0xFFD3`–`0xFFD4`, factory panel) is ttool's `ble-passkey`
(show / set) and `provision --ble-passkey` (written after the identity fields,
recorded as `ble_passkey=NNNNNN`): exactly 6 digits, login + engmode for the
read too, read-back verified. The spec's quoted frames are test vectors.

## Bluetooth status page — not part of ttool parity

ttool has no BLE; nothing on this page mirrors a ttool command. The wire format
is the firmware repo's `docs/BLE_STATUS_SERVICE.md` (authoritative): change
`utils/bleStatus.ts` together with it, keep the spec's §5 example as a test
vector, refuse unknown format versions, ignore trailing bytes.

- Every notification (2-byte change counter) re-reads status and identity; a
  5 s timer re-reads status (uptime / module time / CSQ age do not bump the
  counter). Refreshes coalesce.
- `readValue()` also fires `characteristicvaluechanged` (Web Bluetooth spec),
  so the transport treats only values shorter than the 34-byte status as
  notifications — otherwise every read would trigger another read.
- GATT operations are serialised in the transport (Android refuses a second
  operation in flight).
- The first status read is where pairing happens (the OS passkey dialog); a
  failure there is reported as a pairing problem, with the advice to forget
  the device in Android's Bluetooth settings after a factory reset.
- Feature detection: no `navigator.bluetooth` → iOS needs the Bluefy browser,
  elsewhere Chrome/Edge over https or localhost.

## PWA / offline

The field has no network, so the built site is installable and works offline
after one online visit. No plugin: `public/sw.js` is hand-written and copied
verbatim by Vite. Each page has its own manifest with relative `id` /
`start_url` / `scope` (`./`): `public/manifest.webmanifest` (the tool) and
`public/ble/manifest.webmanifest` ("HX 藍牙狀態"), so they install as two
apps. One worker at the site root serves both: `index.tsx` registers `./sw.js`,
`ble.tsx` registers `../sw.js` (same script, same default scope), both only
when `import.meta.env.PROD`, so the dev server never answers from a cache.

- Two shells, `./` and `ble/` (`SHELLS` in `sw.js`). Install precaches each
  by reading its HTML for the hashed `assets/` files (the first visit loads
  them before the worker controls the page). Navigations are network-first
  with a 4 s fallback to the cached shell of that page (anything under `ble`
  gets the BLE shell); `assets/` is cache-first; other same-origin GETs are
  stale-while-revalidate. A fresh shell prunes only assets that no cached
  shell references: the two pages share chunks.
- Bump `VERSION` in `sw.js` when its caching logic changes; activate deletes
  every other `hx-web-tool-*` cache. A new deploy alone needs no bump.
- Icons (`public/icons/icon-192.png`, `icon-512.png`, the 512 also maskable)
  come from `node scripts/gen-icons.mjs` (Node built-ins only); the PNGs are
  committed.
- Keep every asset path relative (`base: './'`): the site must work under any
  GitHub Pages repo path, and so must the worker (it resolves everything
  against its registration scope).

## i18n

`i18n/zh-TW.ts` is the key source (default language); `i18n/en.ts` is typed
`Record<keyof typeof zhTW, string>`, so a missing translation fails `tsc`.
UI text goes through `t()`. Log lines and op error messages stay English, like
ttool's output.

## Commands

```bash
npm run dev     # local dev server
npm test        # vitest (codec, CRC frames from USER_MANUAL, mock-device flows, BLE decoder)
npm run build   # tsc && vite build
```

Not ported: ttool's stand-alone `dfu` / `bus-mute` / `bus-release` commands
(OTA does both internally).

## OTA (firmware update tab) — ttool `ota`

`utils/ops/ota.ts` is `ota.py run_ota()`; the `nrfutil mcu-manager serial`
half is `utils/smp.ts`, a minimal SMP client over MCUboot's serial-recovery
console framing, on the same `ByteLink` (`OpContext.link`). Supporting
modules, all plain TypeScript: `utils/cbor.ts` (just the CBOR SMP needs,
including zcbor's indefinite-length containers) and `utils/mcuImage.ts`
(parses `zephyr.signed.bin`, recomputes its SHA-512). Device facts come from
the firmware repo's MCUboot build (`sysbuild/mcuboot.conf`, `boot_serial.c`),
keep them in step:

- Lines are marker (`06 09` first, `04 14` after) + base64 + `\n`, **at most
  128 B including marker and newline**, each line decoded on its own — so 124
  base64 chars per line. Packet = `[len BE][8-byte header][CBOR][CRC16-XMODEM BE]`,
  at most 1024 B decoded; uploads send 512 B of image per request.
- Image number **2** (direct image upload → secondary slot), hash **SHA-512**
  (64 B, `image-test` refuses any other length), recovery always at
  **115200**, no `echo` command (probe with image-list), no timeout.
- `tests/fakeMcuboot.ts` simulates the gateway (Modbus slave, then recovery
  parsed line by line the way the C code does); `tests/ota.test.ts` runs the
  whole flow against it.

Deliberate differences from ttool:

- The image hash is taken from the file's TLV, and the upload only counts when
  the device lists **that** hash for slot 1 (ttool regex-scrapes image-list
  text). A file that is not a signed MCUboot image, or whose hash does not
  match its contents, is refused before anything is sent.
- One upload request is re-sent up to 3 times after a lost or corrupted reply
  (uploads are offset-based, so a re-send is harmless; nrfutil retries too).
  This is the one place the "no automatic retry" rule does not apply.
- The local port follows the rate: recovery is entered at the session rate,
  switched to 115200 for SMP, and switched back for the bus-mute release and
  the post-reset Modbus check (the app comes back at its stored host rate).
- A missing reply to the SMP `reset` is a warning, not a failure (the test
  mark is already stored); an unchanged `0xEA6B` afterwards is reported as a
  warning (ttool exits 1), since versions are frozen and same-version
  re-flashes are common.
- SMP frames are not logged one by one (an upload is ~550 requests against a
  500-entry log); the log gets stages and every 10 %.
