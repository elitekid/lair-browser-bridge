# Lair Browser Bridge 약속 문서 (v1)

확장(크롬 MV3)과 Lair 앱이 서로 지킬 약속. 양쪽은 이 문서만 보고 따로 만든다. 바꿀 일이 생기면 이 문서를 먼저 고치고 `protocol` 판 번호를 올린다.

- 저장소: `github.com/elitekid/lair-browser-bridge` (공개, TypeScript, Chrome MV3)
- 확장 쪽 정본: 저장소 `docs/PROTOCOL.md` (이 문서와 같은 내용)
- 대상: 크롬 계열(Chrome·Edge·Brave·Chromium) × macOS·Windows·Linux. 공개판 기준으로 판단한다.

## 0. 원칙

1. 사용자가 누를 짝짓기·승인·확인 카드는 없다. 확장 설치 + Lair 실행이면 바로 붙는다.
2. 남이 못 붙게 하는 것은 구조로 막는다: 크롬 Native Messaging `allowed_origins`(우리 확장 ID만) + 호스트↔앱 사이 사용자 전용 비밀값.
3. 위험 동작도 막지 않고 열어 둔다. 나중에 사용자가 감사해서 꼭 막을 곳만 작게 막는다.
4. 무거운 계산(화면 읽기 정리, 차단 신호 추출, 프레임 크기 계산 등)은 확장 안에서 순수 함수 모듈(`src/compute/`)로 분리한다. 나중에 Pruv wasm으로 갈아 끼울 자리다.

## 1. 연결 구조

```
[크롬 확장 service worker] --chrome.runtime.connectNative--> [Native host 프로세스] --로컬 소켓--> [Lair 앱]
```

- 호스트 이름: `com.lair.browser_bridge`
- 확장은 이 호스트 하나에만 `connectNative` 한다. `externally_connectable` 은 넣지 않는다(웹페이지·다른 확장이 확장에 못 붙음).
- 호스트는 크롬이 띄우는 작은 중계 프로그램이다. 표준입출력(크롬 쪽)과 로컬 소켓(Lair 쪽)을 잇기만 한다. 내용은 해석하지 않는다(hello 인증만 처리).
- 열린 Native 포트는 MV3 service worker를 살려 둔다(Chrome 105+). 그래도 확장은 끊김을 정상 상황으로 다룬다(아래 재연결).

### 1.1 Native Messaging 틀(크롬 규칙)

- 각 메시지: 4바이트 길이(호스트 기계 바이트 순서, 실제로는 little-endian) + UTF-8 JSON.
- 크기 상한: 호스트→확장 1MB, 확장→호스트 64MiB. 따라서 Lair→확장 메시지(명령, 입력 이벤트)는 1MB 아래로 유지한다. 파일 올리기처럼 큰 내용은 v1에 없다.
- 확장→Lair 쪽 화면 프레임은 상한이 넉넉하지만 지연 때문에 프레임 하나 300KB 아래를 목표로 한다(2.6 참고).

### 1.2 호스트 등록(Lair 담당)

Lair가 첫 실행·업데이트 때 감지된 크롬 계열 브라우저마다 호스트 매니페스트를 쓴다. 사용자 조작 없음.

매니페스트:
```json
{
  "name": "com.lair.browser_bridge",
  "description": "Lair Browser Bridge",
  "path": "<절대 경로: 호스트 실행 파일>",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://<스토어 ID>/", "chrome-extension://<개발 ID>/"]
}
```

| OS | 위치 |
|---|---|
| macOS | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`, Edge `~/Library/Application Support/Microsoft Edge/NativeMessagingHosts/`, Brave `~/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/`, Chromium `~/Library/Application Support/Chromium/NativeMessagingHosts/` |
| Linux | `~/.config/google-chrome/NativeMessagingHosts/`, `~/.config/microsoft-edge/…`, `~/.config/BraveSoftware/Brave-Browser/…`, `~/.config/chromium/…` |
| Windows | 매니페스트 파일은 Lair 데이터 폴더에 두고, 레지스트리 `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.lair.browser_bridge`(Edge: `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\…`, Chromium: `HKCU\Software\Chromium\NativeMessagingHosts\…`)의 기본값에 그 파일 경로를 적는다. Brave 는 `BraveSoftware` 키를 읽지 않고 `Google\Chrome`·`Chromium` 키를 읽는다(2026-12-10 Brave 1.100.62 Windows 실측, `BraveSoftware\Brave-Browser` 키만 두면 연결 안 됨). Chrome for Testing 은 `Google\Chrome` 키를 읽는다. |

- `path` 는 OS별 실행 진입점. macOS·Linux는 실행 권한 있는 스크립트(`#!/bin/sh` 로 Lair 번들 Electron을 `ELECTRON_RUN_AS_NODE=1` 로 띄워 호스트 JS 실행), Windows는 `.cmd` 또는 작은 exe. 앱 위치가 바뀌면(업데이트·이동) 다시 쓴다. 정확한 방식은 Lair 쪽이 정한다.
- 확장 ID: 확장 저장소가 키쌍을 만들어 공개키를 `manifest.json` 의 `key` 에 넣어 개발판(압축 풀어 올리기) ID를 고정한다. **개인키는 저장소에 절대 올리지 않는다.** 스토어 등록 뒤 스토어 ID가 정해지면 둘 다 `allowed_origins` 에 둔다. 두 ID는 이 문서 9절에 적는다.

### 1.3 호스트 ↔ Lair 로컬 소켓(Lair 담당, 확장은 몰라도 됨)

- macOS·Linux: Unix 도메인 소켓, Windows: named pipe. 경로는 Lair 데이터 폴더 안 `browser-bridge.json`(사용자만 읽기 권한)에 Lair가 적는다: `{ "socket": "<경로>", "secret": "<무작위 32바이트 hex>", "pid": 1234 }`. 앱을 켤 때마다 새로 만든다.
- 호스트는 시작하면 이 파일을 읽어 소켓에 붙고 `secret` 으로 인증한다. 이 파일을 읽을 수 있는 같은 사용자 프로세스만 붙을 수 있다.
- Lair가 꺼져 있으면 호스트는 확장에 `{"type":"evt","method":"bridge.status","params":{"app":"not_running"}}` 를 보내고 2초마다 다시 시도한다(호스트는 살아 있음). Lair가 뜨면 `{"app":"connected"}`.
- 소켓 틀: 크롬 쪽과 같은 4바이트 길이 + JSON. 호스트는 메시지를 그대로 넘긴다.

## 2. 메시지 형식

### 2.1 봉투

```ts
type Msg =
  | { v: 1; type: "req"; id: string; method: string; params?: object }
  | { v: 1; type: "res"; id: string; ok: true; result?: object }
  | { v: 1; type: "res"; id: string; ok: false; error: { code: ErrorCode; message: string; data?: object } }
  | { v: 1; type: "evt"; method: string; params?: object };
```
- 요청은 어느 쪽이든 보낼 수 있지만 v1에서 명령 요청은 Lair→확장, 이벤트는 주로 확장→Lair.
- `id` 는 보낸 쪽이 만드는 고유 문자열. 응답 제한 시간 기본 30초(요청 `params.timeoutMs` 로 바꿈).
- 모르는 `method` → `error.code = "unknown_method"`. 모르는 필드는 무시한다(앞으로 호환).

### 2.2 오류 코드

`unknown_method`, `bad_params`, `no_tab`(탭 없음·닫힘), `not_attached`, `attach_failed`(chrome://, 웹스토어 등 디버거 금지 페이지 포함), `ref_not_found`, `timeout`, `navigation_failed`, `cdp_error`(data.cdp 에 원문), `busy`, `internal`, `document_changed`(2.5 실행 직전 확인에서 문서·출처가 기대와 다름, data `{ origin, documentId }` 는 지금 문서 값. 이 코드는 Lair 가 `expect*` 를 보냈을 때만 나온다).

### 2.3 시작 인사

연결되면 확장이 먼저:
```json
{"v":1,"type":"req","id":"h1","method":"hello","params":{
  "protocol":1,"extensionVersion":"0.1.0","browser":{"name":"chrome","version":"131.0.0.0",
  "instanceId":"<무작위>","sessionId":"<무작위>"},
  "platform":"mac|win|linux","capabilities":["tabs","read","screenshot","screencast","input","evaluate","document","activate","ended","upload","select","fields"],
  "fileAccess":true}}
```
- `capabilities`: `document`(2.5 `documentId` 결과와 `expect*` 확인), `activate`(2.4 `tabs.activate`·`tabs.activated`), `ended`(2.6 `screencast.ended`), `upload`(2.5 `page.upload`), `select`(2.5 `page.select`), `fields`(2.5 `PageRead` 요소의 `type`·`autocomplete`·`multiple`·`draggable`·`hidden`, 숨은 파일 칸 포함). 이것들은 `protocol` 판을 올리지 않고 더한 것이라, 옛 확장은 `expect*` 를 모르는 필드로 무시하고 그대로 실행하고 `page.upload`·`page.select` 에는 `unknown_method` 를 주며 요소에 새 필드가 없다. `upload` 는 확장에 파일 URL 접근이 허용됐을 때만 넣는다(크롬이 허용 안 된 확장의 `DOM.setFileInputFiles` 를 거절한다. 스토어 설치판은 기본 꺼짐, 압축 안 한 개발판은 기본 켜짐).
- `fileAccess`: 그 허용 여부(`chrome.extension.isAllowedFileSchemeAccess`). `false` 면 Lair 는 '업데이트 필요' 대신 '브라우저 확장 관리 화면의 Lair Browser Bridge 세부정보에서 파일 URL 접근 허용을 켜면 됨' 으로 안내한다. 이 값이 없으면 옛 확장이다. 사용자가 이 설정을 바꾸면 브라우저가 확장을 다시 불러오므로 다음 hello 에 새 값이 온다. Lair 는 hello 에 해당 이름이 있을 때만 그 기능에 기댄다(없으면 `expect*` 로 막힌다고 여기지 않는다).
- `browser.instanceId`: 이 브라우저 프로필의 이 확장 설치마다 한 번 만든 무작위 값(`chrome.storage.local`). 확장·브라우저를 다시 켜도 같다. 지우거나 다시 설치하면 바뀐다.
- `browser.sessionId`: 브라우저를 켤 때마다 새로 만드는 무작위 값(`chrome.storage.session`). 서비스 워커가 다시 떠도 같고, 브라우저를 다시 켜면 바뀐다. 확장이 업데이트·다시 불러오기·끄고 켜기 되어도 바뀐다(그때 탭은 그대로라 Lair 가 소유를 버리는 것은 안전한 쪽으로 틀린 것). 크롬 `tabId` 는 같은 `sessionId` 안에서만 같은 탭을 가리킨다(4절 재연결).

Lair 응답: `{"ok":true,"result":{"protocol":1,"appVersion":"…"}}`. 판 번호가 안 맞으면 Lair가 `ok:false, code:"bad_params", data:{need:<판>}` 를 주고, 양쪽 화면에 "업데이트 필요"를 표시한다.

### 2.4 탭

탭 표현:
```ts
type TabInfo = { tabId: number; windowId: number; url: string; title: string; active: boolean;
  attached: boolean; lairOwned: boolean; status: "loading" | "complete"; favIconUrl?: string };
```

| method (Lair→확장) | params | result |
|---|---|---|
| `tabs.list` | `{ lairOwnedOnly?: boolean }` | `{ tabs: TabInfo[] }` |
| `tabs.open` | `{ url: string; background?: boolean }` | `{ tab: TabInfo }` — Lair 전용 창(2.8)에 연다 |
| `tabs.close` | `{ tabId }` | `{}` |
| `tabs.activate` | `{ tabId, by?: "user"\|"agent"(기본 user) }` | `{ activated: boolean }` — 아래 '탭 앞으로 올리기' |
| `tab.attach` | `{ tabId }` | `{}` — chrome.debugger 붙이기. 사용자 탭도 붙일 수 있다(승인 없음) |
| `tab.detach` | `{ tabId }` | `{}` |

이벤트(확장→Lair): `tabs.updated {tab}`, `tabs.removed {tabId}`, `tab.detached {tabId, reason}`(사용자가 디버깅 표시줄의 "취소"를 누르면 reason `canceled_by_user`), `tabs.activated {tabId, windowId, previousTabId?, byLair}`.

탭 앞으로 올리기(그 창의 활성 탭 바꾸기):
- 크롬은 창마다 활성 탭 하나만 그린다. 뒤 탭은 화면 스트림이 초당 1장대로 떨어진다(맥 CfT 실측: 보이는 탭 13.4fps, 뒤 탭 1.4fps). 그래서 사람이 보려는 탭은 그 창의 활성 탭이어야 한다.
- `by:"user"`: 사람이 Lair 칸에서 크롬 탭을 골랐을 때 Lair 가 부른다. 확장은 그 탭을 그 창의 활성 탭으로 바꾼다(`chrome.tabs.update {active:true}`). 창 포커스·창 앞으로 올리기·최소화 풀기는 하지 않는다(사용자가 다른 앱을 쓰는 중에 크롬이 튀어나오지 않게. 최소화 창은 `window.show` 를 따로 부른다).
- `by:"agent"`: AI 가 탭을 고를 때. 그 탭이 Lair 전용 창(2.8)에 있을 때만 바꾸고, 사용자 창이면 바꾸지 않고 `{activated:false}` 를 준다(사용자가 보는 창의 탭을 AI 가 바꾸지 않게). 창 확인이 먼저라 사용자 창에서 이미 활성인 탭도 `false` 다. 창 확인과 활성화 사이에 사람이 그 탭을 다른 창으로 옮기면 옮긴 창에서 활성이 될 수 있다(남은 한계).
- 그 밖에 이미 활성인 탭이면 아무것도 바꾸지 않고 `{activated:true}`.
- `tabs.activated`: 어느 창이든 활성 탭이 바뀌면 보낸다. `byLair` 는 그 변경이 Lair 명령(`tabs.activate`, 활성으로 연 `tabs.open`, 그 `tabs.open` 이 Lair 창을 새로 만들 때 첫 탭) 때문이면 true, 사용자가 크롬에서 직접 바꿨거나 크롬이 바꿨으면(활성 탭을 닫아 옆 탭이 활성이 됨 등) false. 확장은 그 명령이 도는 동안 대상 탭이 활성이 될 때만 true 로 본다. 같은 순간에 사람이 같은 탭을 고른 것은 구별하지 못해 true 가 될 수 있다(결과가 같아 해가 없다). 활성 `tabs.open` 은 그 창에서 그동안 처음 생긴 탭만 Lair 것으로 보고, Lair 창을 만드는 동안 사람이 다른 새 창을 열면 그 창의 첫 활성도 true 가 될 수 있다(밀리초 단위 겹침, 남은 한계). 기존 `tabs.updated` 의 `active` 변경도 그대로 보낸다.
- 양방향 따라가기와 무한 왕복 막기: Lair 는 `byLair:false` 인 `tabs.activated` 를 받으면 칸 선택을 그 탭으로 옮기되(Lair 가 보여 주는 탭일 때만) 그 반응으로 `tabs.activate` 를 다시 부르지 않는다. `tabs.activate` 는 사람이 Lair 칸에서 직접 고를 때만 부른다. 확장은 이미 활성인 탭에는 이벤트를 만들지 않는다.

모든 페이지 명령은 붙어 있지 않으면 확장이 자동으로 붙인다.

### 2.5 페이지 조작

| method | params | result |
|---|---|---|
| `page.navigate` | `{ tabId, url, waitUntil?: "load"\|"domcontentloaded"\|"none" }` | `{ url, status?: number, documentId }` |
| `page.back` / `page.forward` / `page.reload` | `{ tabId }` | `{}` |
| `page.read` | `{ tabId, maxChars?: number(기본 40000), includeHidden?: false }` | `PageRead` (아래) |
| `page.screenshot` | `{ tabId, format?: "jpeg"\|"png"(기본 jpeg), quality?: 0-100(기본 70), fullPage?: false, maxWidth?: 1600 }` | `{ data: base64, format, width, height, documentId }` |
| `page.click` | `{ tabId, ref?: string, x?: number, y?: number, button?: "left"\|"right"\|"middle", clickCount?: 1 }` | `{}` |
| `page.type` | `{ tabId, ref?: string, text: string, clear?: boolean }` | `{}` — ref 있으면 그 요소에 초점 후 `Input.insertText`. `clear:true` 는 글 넣기 전에 그 칸의 기존 값을 지운다(아래) |
| `page.upload` | `{ tabId, ref: string, files: string[] }` | `{}` — 아래 '파일 올리기' |
| `page.select` | `{ tabId, ref: string, values: string[] }` | `{ selected: string[] }` — 아래 '목록 고르기' |
| `page.press` | `{ tabId, key: string, modifiers?: ("Alt"\|"Control"\|"Meta"\|"Shift")[] }` | `{}` — 키 이름은 DOM `KeyboardEvent.key` |
| `page.scroll` | `{ tabId, ref?: string, dx?: number, dy?: number }` | `{}` |
| `page.hover` | `{ tabId, ref?: string, x?, y? }` | `{}` |
| `page.evaluate` | `{ tabId, expression: string, awaitPromise?: true }` | `{ value: any }`(JSON 가능 값만) |
| `page.wait` | `{ tabId, ms?: number, text?: string, ref?: string, timeoutMs?: 10000 }` | `{ matched: boolean }` |
| `page.signals` | `{ tabId }` | `PageSignals` (2.7) |

좌표 `x,y` 는 페이지 CSS 픽셀(뷰포트 기준). `ref` 와 좌표가 둘 다 오면 `ref` 우선.

- `page.type` 의 `clear:true`: `input`·`textarea` 는 값을 빈 값으로 바꾸고 `input` 이벤트를 낸다. 값은 요소 원형(prototype)의 `value` 설정으로 바꿔서, 요소에 값 추적을 걸어 두는 페이지 프레임워크(React 등)도 바뀐 것으로 알아본다(`text:""` 면 빈 값이 그대로 상태가 된다). 빈 값을 받지 않는 칸(`range`·`color` 등)은 브라우저 규칙대로 기본값이 된다. `contenteditable` 은 전체 선택 뒤 `delete` 편집 명령. 그 밖의 요소는 지우지 않고 초점만 옮긴다. ref 없이 `clear:true` 면 지금 초점 요소에 같은 규칙.
- 파일 올리기(`page.upload`, hello capabilities `upload`): ref 요소가 `input[type=file]` 이 아니면 `bad_params`, ref 를 못 찾으면 `ref_not_found`. CDP `DOM.setFileInputFiles` 로 그 칸의 파일 목록을 `files` 로 바꾼다(이전 선택은 대체, 브라우저가 `input`·`change` 이벤트를 낸다). `files` 는 로컬 절대 경로 문자열 배열이고 Lair 가 검사해 만든 임시 사본을 준다. 확장은 경로를 검사·읽지 않는다(크롬이 그 경로를 그대로 쓴다). 배열이 아니거나, 비었거나, 문자열이 아닌 값이 있으면 `bad_params`(빈 배열은 크롬에서 아무 일도 안 일어나 거절한다). `multiple` 이 없는 칸에 두 개 이상, 폴더 칸(`webkitdirectory`)도 바꾸기 전에 `bad_params`(크롬이 첫 경로만 쓰거나 폴더로 읽어서). 이미 같은 경로의 파일이 골라져 있으면 크롬은 `input`·`change` 대신 `cancel` 만 낸다(Lair 는 매번 새 임시 사본을 주므로 보통 생기지 않는다). 확장에 파일 URL 접근이 없으면 hello 에 `upload` 가 없고, 그래도 부르면 크롬 거절이 `cdp_error` 로 온다. 포인터 표시(2.6)는 없다. 화면에서 숨긴 파일 칸(꾸민 단추 뒤에 감춘 흔한 모양)도 `page.read` 가 ref 를 준다(아래 `PageRead` `hidden`). 크기가 없거나 숨긴(`display:none`·`visibility:hidden`) 요소의 ref 로 `page.click`·`page.hover`·`page.scroll` 을 부르면 `bad_params` 다(그 좌표에는 다른 요소가 있어서). 투명하게 겹친 칸(`opacity:0`)은 자리가 있어 누를 수 있다.
- 목록 고르기(`page.select`, hello capabilities `select`): ref 요소가 `select` 가 아니거나 꺼져 있으면(`disabled`) `bad_params`, 못 찾으면 `ref_not_found`. `values` 가 배열이 아니거나, 비었거나, 문자열이 아닌 값이 있으면 `bad_params`. 각 값은 option 의 `value` 와 같거나, 앞뒤 공백 빼고 연속 공백 하나로 줄여서 목록에 보이는 이름(`label` 속성, 없으면 글) 또는 option 글과 같으면 맞는다. 꺼진 option(`disabled`, 꺼진 `optgroup` 안 포함)은 고르지 않는다. `multiple` 칸은 맞는 option 을 모두 고르고 나머지 켜진 option 은 해제한다(꺼진 option 의 선택 상태는 그대로). `multiple` 이 아닌 칸은 하나를 고르면 브라우저가 이전 선택(꺼진 안내 option 포함)을 해제한다. `multiple` 이 아니면 `values` 순서로 처음 맞는 하나만 고른다. 맞는 것이 하나도 없으면 아무것도 바꾸지 않고 `{ selected: [] }`. 바꿨으면 `input`·`change` 이벤트를 낸다(사람이 고를 때처럼 버블). 결과 `selected` 는 바꾼 뒤 골라진 option 들의 `value` 다. 포인터 표시(2.6)는 `click` 으로 그 칸 가운데.

실행 직전 문서 확인(엉뚱한 문서에 명령이 가지 않게):
- `page.read`·`page.screenshot`·`page.navigate` 결과에 `documentId: string` 이 붙는다. 그 탭 주 프레임의 지금 문서 표시(CDP 주 프레임 `loaderId`)다. `page.navigate` 는 새 문서면 그 탐색의 `loaderId`, 같은 문서 안 이동이면 지금 값을 준다. 새 문서를 읽으면(탐색·새로고침·리다이렉트) 바뀌고, 같은 문서 안 이동(`pushState`·`#해시`)에는 안 바뀐다. 읽기·찍기 전에 값을 잡으므로 그사이 문서가 바뀌면 다음 확인이 실패하는 쪽으로 틀린다.
- `page.click`·`page.hover`·`page.scroll`·`page.type`·`page.press`·`page.evaluate`·`page.upload`·`page.select` 는 `expectOrigin?: string`(예 `https://example.com`, 주 프레임 URL 의 origin)·`expectDocumentId?: string` 을 받는다. 주면 확장이 페이지를 바꾸는 첫 단계 직전(ref 위치 잡기·초점·지우기보다 먼저)에 확인하고, AI 포인터 이동(2.6)이 있는 명령은 그 뒤 실제 입력 직전에 한 번 더 확인한다(`page.type` 은 지우기·초점 뒤 글 넣기 직전). 첫 확인에서 다르면 아무것도 하지 않고 `document_changed`. 두 번째 확인에서 다르면 입력은 보내지 않지만 그 전에 한 일(초점 옮기기, `clear:true` 로 지운 것, 포인터 이동의 마우스 이동 이벤트)은 되돌리지 않는다. 확인은 입력을 보내기 직전 한 번이라 여러 단계 입력(보조키 누른 뒤 본키 등) 도중 문서가 바뀌는 것은 막지 못한다. 둘 다 안 주면 확인하지 않는다(추가 비용 없음).
- Lair 는 승인·판정에 쓴 문서의 `documentId`(또는 승인한 origin)를 보내면 된다. 리다이렉트로 다른 출처에 간 경우도 여기서 걸린다.

`PageRead`:
```ts
type PageRead = {
  url: string; title: string; status?: number;
  documentId: string;      // 아래 '실행 직전 문서 확인'
  text: string;            // 보이는 본문 글을 읽기 순서로, maxChars 에서 자름
  truncated: boolean;
  elements: Array<{        // 조작할 수 있는 요소
    ref: string;           // "e1", "e2"… page.read 마다 새로 매김. 다음 page.read 전까지 유효
    role: string;          // button, link, textbox, checkbox, combobox, …
    name: string;          // 보이는 이름(접근성 이름)
    value?: string; checked?: boolean; disabled?: boolean; href?: string;
    type?: string;         // input 의 type(소문자): "text"·"password"·"email"·"file"… input 에만
    autocomplete?: string; // autocomplete 속성(소문자, 앞뒤 공백 뺌): "username"·"current-password"·"one-time-code"… 있을 때만
    multiple?: true;       // select·input(file·email)의 multiple
    draggable?: true;      // draggable="true" 요소(대소문자 무관, 끌 수 있음)
    hidden?: true;         // 화면에 안 보이는 요소(includeHidden:false 면 input[type=file] 만 이렇게 들어옴). 클릭·좌표 대상 아님
    box: { x: number; y: number; w: number; h: number };  // CSS 픽셀
  }>;
  signals: PageSignals;    // page.read 가 같이 돌려줌(2.7)
};
```
- 요소 목록: 링크·단추·입력 칸·select·textarea·contenteditable·onclick·tabindex·조작 역할(`role`)에 더해 `draggable="true"` 요소를 넣는다. `includeHidden:false` 면 보이는 요소만 넣되 `input[type=file]` 은 숨어 있어도 넣고 `hidden:true` 를 단다. 파일 칸의 `role` 은 `button`(크롬 접근성 역할과 같음), `type:"file"` 로 가려낸다. 비밀번호 칸은 `value` 를 싣지 않는다(이전과 같음).
- ref 는 확장이 페이지 요소에 `data-lair-ref` 속성을 달아 기억하거나(간단) CDP backendNodeId 표로 기억한다. 구현은 확장이 정한다. 텍스트·요소 정리는 `src/compute/` 순수 함수로.
- Lair는 이 결과를 기존 `browser_read` 출력 모양으로 바꿔 AI 에 준다.

### 2.6 화면 스트림(앱 안에서 크롬 보기·직접 조작)

| method (Lair→확장) | params | result |
|---|---|---|
| `screencast.start` | `{ tabId, maxWidth?: 1280, maxHeight?: 800, quality?: 60, everyNthFrame?: 1, maxFps?: 15 }` | `{ streamId: string }` |
| `screencast.stop` | `{ streamId }` | `{}` |
| `screencast.ack` | `{ streamId, frameId }` | 응답 없음(evt 로 보내도 됨) |

프레임 이벤트(확장→Lair):
```json
{"v":1,"type":"evt","method":"screencast.frame","params":{
  "streamId":"s1","tabId":12,"frameId":42,"format":"jpeg","data":"<base64>",
  "meta":{"deviceWidth":1280,"deviceHeight":720,"pageScaleFactor":1,"offsetTop":0,
          "scrollOffsetX":0,"scrollOffsetY":0,"timestamp":1765350000.123},
  "source":"screencast|screenshot"}}
```
- 확장은 CDP `Page.startScreencast`(jpeg) 프레임을 받으면 바로 CDP `Page.screencastFrameAck` 를 하고, Lair 쪽 흐름 제어는 `screencast.ack` 로 한다: Lair가 ack 하지 않은 프레임이 2장 넘으면 확장은 새 프레임을 버리고 가장 최근 것만 기억했다가 ack 오면 보낸다(밀림 방지).
- 끊김 대체: 1.5초 동안 프레임이 없고 탭이 살아 있으면 확장이 `Page.captureScreenshot`(jpeg) 을 1초 간격으로 보내고 `source:"screenshot"` 표시. 숨은 탭·최소화 창에서 둘 다 멈추면 `screencast.stalled {streamId, reason:"hidden"|"minimized"|"unknown"}` 이벤트를 보낸다. Lair는 "크롬 창이 가려져 화면이 멈췄어" 를 표시하고 `window.show` 를 부를 수 있게 한다.
- 프레임 크기: maxWidth 1280, quality 60 이 기본. 프레임 하나가 300KB 를 넘으면 확장이 다음 프레임부터 quality 를 10씩 내리고(최저 30), 그래도 넘으면 크기를 0.75배로 줄인다.
- `screencast.status` 이벤트: `{streamId, fps, avgBytes, source}` 5초마다(표시·조정용).
- 스트림은 탭마다 하나다. 같은 탭에 `screencast.start` 가 다시 오면 이전 스트림을 끝내고 새 `streamId` 를 준다. Lair 안 여러 보기가 같은 탭을 보면 Lair 가 스트림 하나를 나눠 쓴다.
- `screencast.ended {streamId, tabId, reason:"replaced"|"tab_closed"|"detached"}`: `screencast.stop` 말고 다른 까닭으로 스트림이 끝나면 보낸다(같은 탭 새 start, 탭 닫힘, 디버거 분리). 그 뒤 그 `streamId` 로는 프레임이 오지 않고 ack 는 무시된다.
- Native 연결이 끊기거나 `bridge.status {app:"not_running"}` 이면 확장은 모든 스트림을 멈추고 따로 알리지 않는다. 그 연결에서 받은 `streamId` 는 모두 무효이고, 다시 붙은 뒤 보려면 `screencast.start` 를 새로 부른다(4절).

사람 입력(Lair→확장, 응답 필요 없음 — `type:"evt"` 로 보낸다, 지연을 줄이려고):

| method | params |
|---|---|
| `input.mouse` | `{ tabId, kind: "move"\|"down"\|"up"\|"wheel", x, y, button?: "left"\|"right"\|"middle"\|"none", clickCount?: number, deltaX?: number, deltaY?: number, modifiers?: number }` |
| `input.key` | `{ tabId, kind: "down"\|"up", key: string, code: string, text?: string, modifiers?: number }` |
| `input.text` | `{ tabId, text: string }` (한글 IME 완성 글자는 이걸로) |

- 좌표 변환은 Lair 담당: 보기 칸의 픽셀 → 프레임 픽셀 → `meta.deviceWidth/Height` 기준 CSS 픽셀(`/ pageScaleFactor`, `offsetTop` 빼기). 확장은 받은 값을 `Input.dispatchMouseEvent`·`Input.dispatchKeyEvent`·`Input.insertText` 로 그대로 넣는다.
- `modifiers` 비트: Alt=1, Ctrl=2, Meta=4, Shift=8 (CDP 와 같음).
- move 는 Lair가 초당 30회 이하로 줄여 보낸다.

AI 동작 보이기(포인터 표시):
- 확장은 AI 명령(`page.click`·`page.hover`·`page.type`·`page.scroll`·`page.press`)을 실행하기 직전에(`page.select` 포함) 이벤트 `agent.pointer {tabId, x, y, action:"move"|"click"|"type"|"scroll"|"press", ref?, box?}` 를 보낸다(x,y·box 는 CSS 픽셀, ref 만 받았으면 그 요소 가운데).
- 확장은 클릭·호버 전에 이전 위치에서 목표까지 `Input.dispatchMouseEvent(mouseMoved)` 를 몇 단계(기본 8단계, 합계 150ms 안팎) 보내 페이지의 호버 반응이 실제처럼 일어나게 한다. 이 지연 값은 `src/protocol.ts` 상수. 단 그 탭에 열린 screencast 가 없으면(아무도 안 보면) 단계 나누기 없이 목표 위치로 `mouseMoved` 한 번만 보내고 바로 누른다 — 보는 사람이 있을 때만 천천히 옮긴다(포인터 때문에 느려지지 않게).
- Lair 보기 칸은 `agent.pointer` 로 프레임 위에 AI 포인터를 그린다(이전 위치에서 부드럽게 이동, 클릭이면 퍼지는 원, 입력이면 대상 상자 테두리). 페이지 DOM 은 건드리지 않는다 — AI 가 받는 스크린샷·읽기 결과에 포인터가 섞이지 않게.
- 크롬 창 자체에도 보이게 하려면 CDP `Overlay.highlightRect`(DOM 변경 없음)로 대상 상자를 잠깐 표시한다. 이 표시가 screencast·screenshot 에 찍히는지 첫 묶음에서 실제로 재고, 찍히면 스크린샷 직전에 `Overlay.hideHighlight` 한다.
- 사람의 실제 OS 마우스 포인터는 움직이지 않는다(사용자가 다른 일을 해도 방해 없음).

### 2.7 차단 판정 신호

판정(blocked/challenge/login/rate_limited/unknown)은 **Lair가 지금 쓰는 pageAccess 판정 하나로** 한다(판정 기준 두 벌 금지). 확장은 신호만 모은다:
```ts
type PageSignals = {
  url: string; finalUrl: string; status?: number;      // 주 문서 HTTP 상태(Network 이벤트에서)
  title: string; textSample: string;                   // 앞부분 2000자
  hasPasswordField: boolean; hasCaptchaFrame: boolean;  // recaptcha/hcaptcha/turnstile iframe·스크립트
  responseHeaders?: Record<string, string>;            // server, cf-ray, retry-after 등 몇 개만
  redirectChain?: string[];
};
```
Lair는 이 신호를 기존 판정 함수에 넣고, 크롬 탭 결과 앞에도 Lair 브라우저와 같은 "site-access verdict" 를 붙인다.

### 2.8 창

| method | params | result |
|---|---|---|
| `window.ensure` | `{ width?: 1280, height?: 800 }` | `{ windowId }` — Lair 전용 창(일반 창, 초점 안 뺏음, 탭 묶음 "Lair" 색 파랑) 이 없으면 만든다 |
| `window.show` | `{ windowId }` | `{}` — 최소화 풀기(화면 스트림 끊김 대응) |

- AI 가 여는 탭은 이 전용 창에 연다(사용자 창의 활성 탭을 빼앗지 않게, 숨은 탭 그리기 멈춤 피하려고). 전용 창 탭은 탭 묶음 "Lair" 에 넣는다.
- 사용자 탭을 붙인 경우 그 탭은 그 자리에 둔다.

## 3. 권한(확장 manifest)

`"permissions": ["debugger", "nativeMessaging", "tabs", "tabGroups", "storage", "alarms"]`. `host_permissions`·`content_scripts`·`externally_connectable` 없음(CDP 로 다 한다). `chrome.debugger` 를 붙이면 크롬이 "디버깅 중" 표시줄을 띄운다 — 크롬이 강제하는 것이라 끌 수 없고, 사용자가 "취소"를 누르면 `tab.detached` 이벤트로 알린다.

## 4. 연결 상태·재연결

- 확장: 시작·설치·`alarms`(1분)마다 연결 확인. 끊기면 1, 2, 4, 8 … 최대 30초 간격으로 다시 `connectNative`. `chrome.runtime.lastError` 가 "Specified native messaging host not found" 면 상태 `host_missing`(Lair 미설치·미등록) 으로 두고 확장 팝업에 "Lair를 설치하고 실행하세요" 와 내려받기 링크를 보인다.
- 확장 팝업(툴바 아이콘): 상태 `connected / app_not_running / host_missing / update_needed`, Lair 가 잡은 탭 목록. 버튼 없음(필요 없으면).
- Lair: 상태 `connected / extension_missing / app_only`(호스트는 있는데 확장이 안 붙음) 를 브라우저 칸·설정에 표시. 확장 없으면 설치 안내(스토어 링크, 스토어 전엔 개발판 설치 방법).
- 재연결 뒤 탭 되찾기: 연결이 끊겼다 다시 붙으면(서비스 워커 재시작, 호스트·앱 재시작) Lair 는 hello 의 `browser.instanceId` 로 같은 브라우저 프로필인지 알고, `browser.sessionId` 가 전과 같으면 전에 잡은 `tabId`·소유(대화별 탭)를 그대로 되살린다(`tabs.list` 로 아직 있는지 확인). `sessionId` 가 다르면 브라우저가 다시 켜졌거나 확장이 다시 불러와진 것이라(2.3) 전 `tabId` 는 다른 탭일 수 있으므로 전 소유를 모두 버린다. 화면 스트림은 어느 경우든 새로 연다(2.6). 확장 쪽 `lairOwned`(Lair 가 연 탭 표시)는 브라우저가 켜져 있는 동안만 유지된다.
- 연결된 크롬이 여러 개(크롬+엣지 등)면 각 연결을 `browserId` 로 구분하고(같은 브라우저가 다시 붙을 때 같은 값이 되게 `browser.instanceId` 를 쓰는 것을 권함), Lair 는 연결마다 탭 목록을 따로 가진다. v1 첫 묶음은 하나만 있어도 된다.

## 5. Lair 쪽 기능(요약 — 자세한 건 Lair 저장소가 정함)

1. 호스트 실행 파일 + 매니페스트·레지스트리 등록(1.2), 로컬 소켓 서버·비밀 파일(1.3).
2. AI 도구: 기존 `browser_*` 에 크롬 탭 대상 추가. `browser_open`/`browser_list` 에 대상 `lair`(기본) / `chrome` 선택, 크롬 탭 id 는 `chrome:<browserId>:<tabId>` 꼴로 구분해 다른 `browser_*` 가 그대로 받게 한다. agent-call 쪽도 같이.
3. 차단 판정을 크롬 탭 결과에도(2.7).
4. 연결 상태·설치 안내·AI 가 잡은 크롬 탭 표시.
5. 앱 안 크롬 보기: 브라우저 칸에 "크롬 탭" 보기 — 프레임을 canvas 에 그림, 사람 마우스·키·한글 입력을 `input.*` 로 보냄. 기존 원격 보기·넘겨받기(handoff) 화면 재사용 검토.

## 6. 확장 쪽 기능(요약 — 자세한 건 이 저장소가 정함)

1. MV3 service worker: Native 포트, 메시지 배분, 재연결(4).
2. CDP 래퍼: attach/detach, 명령 보내기, 이벤트 받기, 탭별 상태.
3. 2.4~2.8 명령 구현. 계산은 `src/compute/`(순수 함수, 입력·출력 JSON, DOM·chrome API 없음) — 나중에 Pruv wasm 으로 교체.
4. 팝업(상태 표시).
5. 저장소: `README`(설치·개발판 ID·보안 설명), `docs/PROTOCOL.md`, `docs/RELEASE-CHECKLIST.md`(크롬 웹스토어 + 파이어폭스 AMO: Pruv 원본 + 생성 Rust 소스 + `build-for-amo` 스크립트 제출). 주의: 파이어폭스에는 `chrome.debugger` 가 없어 같은 방식이 안 된다 — 파이어폭스판은 범위를 따로 정한다(v1 밖).
6. 테스트: `src/compute/` 단위 시험 + 가짜 Native 호스트로 메시지 왕복 시험.

## 7. 첫 묶음 완료 조건(양쪽 같이 확인)

1. 실제 크롬(mac)에 개발판 확장 설치 → Lair 실행 → 사용자 조작 없이 `hello` 성공, 양쪽 상태 `connected`.
2. Lair AI 도구로 크롬 탭 하나 열기(`tabs.open`) → `page.read` 결과를 `browser_read` 모양으로 받음 → `page.screenshot` 받음.
3. Lair 브라우저 칸에서 그 탭 화면이 움직이는 것으로 보이고(screencast), 사람이 그 화면에서 클릭·입력하면 크롬 탭에 반영됨.
4. 실제 확인: 전용 창이 다른 창 뒤에 가려졌을 때 / 최소화됐을 때 / 탭이 백그라운드일 때 프레임이 오는지 기록. 끊기면 스크린샷 대체·`screencast.stalled` 가 동작하는지.
5. 차단 신호: 로그인 화면 한 곳에서 `signals` → Lair 판정이 `login` 으로 나옴.

## 8. 판 관리

- 이 문서 판 = `protocol: 1`. 필드 추가(무시 가능)는 판을 안 올린다. 뜻이 바뀌거나 필수 필드가 생기면 올린다.
- 양쪽이 이 문서와 다르게 만들어야 할 사정이 생기면, 고치기 전에 상대 쪽(Lair 저장소·이 저장소)에 알리고 문서를 먼저 고친다.

## 9. 정해지면 채울 값

- 개발판 확장 ID: `jkpjkanbkakbokpgcodgcnpjcebhiaen` (저장소 `static/manifest.json` 의 `key` 로 고정. 확인: `npm run extension-id`). `allowed_origins` 에 `chrome-extension://jkpjkanbkakbokpgcodgcnpjcebhiaen/`
- 스토어 확장 ID(2026-12-10 초안 등록으로 받음, 심사 전이라 공개 페이지는 아직 없음):
  - 크롬 웹스토어(Chrome·Brave·Chromium·네이버 웨일이 여기서 설치): `kcchknnonmbecahnfaagciofpcgfljkh` → `chrome-extension://kcchknnonmbecahnfaagciofpcgfljkh/`
  - Microsoft Edge Add-ons(CRX ID): `kfmkbmkhaoepedjfbgoedaeohipnkmfn` → `chrome-extension://kfmkbmkhaoepedjfbgoedaeohipnkmfn/` (Store ID `0RDCKFNXN46T`)
  - 호스트 매니페스트 `allowed_origins` 에는 개발판·크롬 스토어·엣지 세 ID 를 모두 넣는다(브라우저마다 같은 매니페스트를 써도 된다).
- 호스트 실행 파일 경로 규칙: (Lair 쪽이 적음)
