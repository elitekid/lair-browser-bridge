# Lair Browser Bridge 약속 문서 (v1)

확장(크롬 MV3)과 Lair 앱이 서로 지킬 약속. 양쪽은 이 문서만 보고 따로 만든다. 바꿀 일이 생기면 이 문서를 먼저 고치고 `protocol` 판 번호를 올린다.

- 저장소: `github.com/elitekid/lair-browser-bridge` (공개, TypeScript, Chrome MV3)
- 확장 쪽 정본: 저장소 `docs/PROTOCOL.md` (이 문서와 같은 내용)
- 대상: 크롬 계열(Chrome·Edge·Brave·네이버 웨일·Vivaldi·Chromium) × macOS·Windows·Linux. 공개판 기준으로 판단한다.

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
| macOS | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`, Edge `~/Library/Application Support/Microsoft Edge/NativeMessagingHosts/`, Brave `~/Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/`, Chromium `~/Library/Application Support/Chromium/NativeMessagingHosts/`, 웨일 `~/Library/Application Support/Naver/Whale/NativeMessagingHosts/`, Vivaldi `~/Library/Application Support/Vivaldi/NativeMessagingHosts/` |
| Linux | `~/.config/google-chrome/NativeMessagingHosts/`, `~/.config/microsoft-edge/…`, `~/.config/BraveSoftware/Brave-Browser/…`, `~/.config/chromium/…`, `~/.config/naver-whale/…`, `~/.config/vivaldi/…` |
| Windows | 매니페스트 파일은 Lair 데이터 폴더에 두고, 레지스트리 `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.lair.browser_bridge`(Edge: `HKCU\Software\Microsoft\Edge\NativeMessagingHosts\…`, Chromium: `HKCU\Software\Chromium\NativeMessagingHosts\…`)의 기본값에 그 파일 경로를 적는다. Brave 는 `BraveSoftware` 키를 읽지 않고 `Google\Chrome`·`Chromium` 키를 읽는다(2026-12-10 Brave 1.100.62 Windows 실측, `BraveSoftware\Brave-Browser` 키만 두면 연결 안 됨). Chrome for Testing 은 `Google\Chrome` 키를 읽는다. 웨일·Vivaldi 도 자기 이름 키(`Naver\Whale`·`Vivaldi`)가 아니라 `Google\Chrome` 키를 읽는다(2026-12-10 웨일 5.41·Vivaldi 8.3 Windows 실측). |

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
- 요청은 어느 쪽이든 보낼 수 있지만 v1에서 명령 요청은 Lair→확장, 이벤트는 주로 확장→Lair. 확장→Lair 요청은 `hello`(2.3)와 `share`(2.9) 둘뿐이다.
- `id` 는 보낸 쪽이 만드는 고유 문자열. 응답 제한 시간 기본 30초(요청 `params.timeoutMs` 로 바꿈).
- 모르는 `method` → `error.code = "unknown_method"`. 모르는 필드는 무시한다(앞으로 호환).

### 2.2 오류 코드

`unknown_method`, `bad_params`, `no_tab`(탭 없음·닫힘), `not_attached`, `attach_failed`(chrome://, 웹스토어 등 디버거 금지 페이지 포함. 페이지가 답이 없어 못 붙였으면 data `{ reason: "page_blocked" }`, 2.4), `ref_not_found`, `timeout`, `navigation_failed`, `cdp_error`(data.cdp 에 원문), `busy`, `internal`, `document_changed`(2.5 실행 직전 확인에서 문서·출처가 기대와 다름, data `{ origin, documentId }` 는 지금 문서 값. 이 코드는 Lair 가 `expect*` 를 보냈을 때만 나온다), `field_changed`(2.5 `expectField` 확인에서 칸이 기대와 다름, data `{ type, autocomplete, focusMoved? }` 는 지금 칸 값. 이 코드는 Lair 가 `expectField` 를 보냈을 때만 나온다), `dialog_open`(2.4 탭에 alert·confirm·prompt 가 열려 명령을 못 함, data `{ type, message, defaultPrompt? }`), `share_failed`(2.9 Lair 가 `share` 를 받지 못함, message 는 사람용), `lair_not_ready`(2.9 Lair 의 작업 폴더가 아직 준비되지 않아 `share` 를 넣을 곳이 없음: 작업 폴더가 없음, 폴더에 문제가 있음, 재시작 대기 등. Lair 만 낸다), `tab_hidden`(2.5 탭이 화면에 안 그려지는 중이라 CDP 입력이 버려질 명령을 거절함, data `{ visibility, reason }`, `reason` 은 `screencast.stalled` 와 같은 `"hidden"|"minimized"|"unknown"`. 아무것도 바꾸기 전에 낸다).

### 2.3 시작 인사

연결되면 확장이 먼저:
```json
{"v":1,"type":"req","id":"h1","method":"hello","params":{
  "protocol":1,"extensionVersion":"0.1.0","browser":{"name":"chrome","version":"131.0.0.0","engineVersion":"131.0.0.0",
  "instanceId":"<무작위>","sessionId":"<무작위>"},
  "platform":"mac|win|linux","capabilities":["tabs","read","screenshot","screencast","input","evaluate","document","activate","ended","upload","select","fields","field","values","readSelector"],
  "fileAccess":true}}
```
- `capabilities`: `document`(2.5 `documentId` 결과와 `expect*` 확인), `activate`(2.4 `tabs.activate`·`tabs.activated`), `ended`(2.6 `screencast.ended`), `upload`(2.5 `page.upload`), `select`(2.5 `page.select`), `fields`(2.5 `PageRead` 요소의 `type`·`autocomplete`·`multiple`·`draggable`·`hidden`, 숨은 파일 칸 포함), `field`(2.5 `page.type`·`page.select` 의 `expectField` 확인. `field` 가 없는 확장, 예를 들어 `select` 만 있는 판은 `expectField` 를 무시하고 그대로 실행하므로 Lair 는 `field` 가 있을 때만 이 보호에 기댄다), `values`(2.5 `page.type` 이 날짜·시각·색·범위 칸에 값을 넣고 다시 읽어 확인. 없는 확장은 그런 칸을 비운 채 `{}` 를 줄 수 있으니 Lair 는 `values` 가 없으면 그 성공을 믿지 말고 값을 따로 확인한다), `readSelector`(2.5 `page.read` 의 `selector`). 이것들은 `protocol` 판을 올리지 않고 더한 것이라, 옛 확장은 `expect*`·`expectField` 를 모르는 필드로 무시하고 그대로 실행하고 `page.upload`·`page.select` 에는 `unknown_method` 를 주며 요소에 새 필드가 없다. `upload` 는 확장에 파일 URL 접근이 허용됐을 때만 넣는다(크롬이 허용 안 된 확장의 `DOM.setFileInputFiles` 를 거절한다. 스토어 설치판은 기본 꺼짐, 압축 안 한 개발판은 기본 켜짐).
- `fileAccess`: 그 허용 여부(`chrome.extension.isAllowedFileSchemeAccess`). `false` 면 Lair 는 '업데이트 필요' 대신 '브라우저 확장 관리 화면의 Lair Browser Bridge 세부정보에서 파일 URL 접근 허용을 켜면 됨' 으로 안내한다. 이 값이 없으면 옛 확장이다. 사용자가 이 설정을 바꾸면 브라우저가 확장을 다시 불러오므로 다음 hello 에 새 값이 온다. Lair 는 hello 에 해당 이름이 있을 때만 그 기능에 기댄다(없으면 `expect*` 로 막힌다고 여기지 않는다).
- `browser.name`: `chrome`·`edge`·`brave`·`whale`·`vivaldi`·`opera`·`chromium` 중 하나(모르는 크롬 계열은 `chromium`). Lair 는 자유 문자열로 받아 이름을 보여 준다. 웨일은 브랜드 `Whale` 로, Vivaldi 는 `Google Chrome` 브랜드를 흉내 내므로 창 정보의 `vivExtData` 키로 가린다(창이 하나도 없을 때의 hello 는 `chrome` 으로 올 수 있고, 다음 hello 에서 바로잡힌다).
- `browser.version`: 브라우저 제품 판(Chrome·Edge·Brave·웨일은 자기 판, 예 웨일 `5.41.429.7`). 제품 판을 알려 주지 않는 브라우저(Vivaldi·Chromium·Opera)는 엔진 판과 같다. `browser.engineVersion`: Chromium 엔진 판(`fullVersionList` 의 `Chromium`, 없으면 UA). `protocol` 판을 올리지 않고 더한 필드라 옛 확장 hello 에는 없다.
- `browser.instanceId`: 이 브라우저 프로필의 이 확장 설치마다 한 번 만든 무작위 값(`chrome.storage.local`). 확장·브라우저를 다시 켜도 같다. 지우거나 다시 설치하면 바뀐다.
- `browser.sessionId`: 브라우저를 켤 때마다 새로 만드는 무작위 값(`chrome.storage.session`). 서비스 워커가 다시 떠도 같고, 브라우저를 다시 켜면 바뀐다. 확장이 업데이트·다시 불러오기·끄고 켜기 되면 `chrome.storage.session` 이 지워지므로, 확장은 `sessionId`·Lair 가 연 탭·붙인 탭·Lair 창 번호를 탭마다의 디버거 대상 id(`chrome.debugger.getTargets` 의 `id`, 브라우저가 탭마다 만든 무작위 값)와 함께 `chrome.storage.local` 에도 적어 둔다. 확장이 새로 뜰 때 적어 둔 (탭 번호, 대상 id) 가운데 지금도 그대로인 탭이 하나라도 있으면 같은 브라우저 실행으로 보고 같은 `sessionId` 와 그 탭들의 소유·붙임만 되살린다. 옛 확장의 디버거 연결은 이때 끊겨 있으므로, 붙임이 되살아난 탭(`attached:true`)은 그 탭에 대한 다음 명령이 디버거를 다시 붙인다(Lair 가 없을 때 디버거를 붙이지 않고 hello 가 탭을 기다리지 않게). 그 사이 `tab.detach` 는 성공하고, 다시 붙이지 못하면 `tab.detached`(reason `reattach_failed`)를 보낸다. 되살리기를 위한 읽기가 실패하면 적어 둔 것을 지우고 새 값으로 시작한다(전과 같은 안전한 쪽). 맞는 탭이 없으면(브라우저를 다시 켬, 탭을 다 닫음) 새 값을 만든다. 크롬 `tabId` 는 같은 `sessionId` 안에서만 같은 탭을 가리킨다(4절 재연결).

Lair 응답: `{"ok":true,"result":{"protocol":1,"appVersion":"…"}}`. 판 번호가 안 맞으면 Lair가 `ok:false, code:"bad_params", data:{need:<판>}` 를 주고, 양쪽 화면에 "업데이트 필요"를 표시한다.

### 2.4 탭

탭 표현:
```ts
type TabInfo = { tabId: number; windowId: number; url: string; title: string; active: boolean;
  attached: boolean; lairOwned: boolean; status: "loading" | "complete"; favIconUrl?: string;
  conversation?: string; transferred?: boolean; openerTabId?: number;
  dialog?: { type: string; message: string; defaultPrompt?: string };
  downloads?: { guid: string; name: string; state: string }[] };
```

| method (Lair→확장) | params | result |
|---|---|---|
| `tabs.list` | `{ lairOwnedOnly?: boolean; downloadsFor?: string }` | `{ tabs: TabInfo[] }` |
| `tabs.open` | `{ url: string; background?: boolean; conversation?: string }` | `{ tab: TabInfo }` — Lair 전용 창(2.8)에 연다 |
| `tabs.close` | `{ tabId }` | `{}` |
| `tabs.activate` | `{ tabId, by?: "user"\|"agent"(기본 user) }` | `{ activated: boolean }` — 아래 '탭 앞으로 올리기' |
| `tab.attach` | `{ tabId, conversation?: string }` | `{}` — chrome.debugger 붙이기. 사용자 탭도 붙일 수 있다(승인 없음). 아래 '대화와 탭' |
| `tab.detach` | `{ tabId }` | `{}` |
| `page.dialog` | `{ tabId, accept: boolean, text?: string }` | `{}` — 열린 alert·confirm·prompt 에 확인(accept)·취소, prompt 면 `text` 입력 |
| `page.console` | `{ tabId }` | `{ lines: string[] }` — 아래 '콘솔' |

이 절의 `conversation`·`transferred`·`openerTabId`·`dialog`·`downloads`·`page.dialog`·`page.console`·`turnId` 는 판 1 안에서 더한 것이다(옛 확장은 모르는 필드로 무시하고 새 메서드에 `unknown_method` 를 준다).

대화와 탭:
- `conversation` 은 Lair 가 정한 대화 식별자(확장은 뜻을 모르는 문자열)다. `tabs.open` 에 주면 그 탭을 그 대화 것으로 적는다. 확장은 이 값을 브라우저가 켜져 있는 동안 탭마다 지니고(`TabInfo.conversation`), 확장을 다시 불러오거나 업데이트해도 2.3 의 방법으로 남긴다.
- 물려받기: Lair 가 연 탭이나 대화로 넘긴 탭에서 페이지가 새 탭을 열면(`window.open`·`target="_blank"`) 새 탭이 부모의 대화와 `lairOwned` 를 물려받고 `tabs.updated` 로 알린다. 넘긴 탭에서 열린 새 탭은 사용자 탭이라 Lair 가 스스로 붙일 수 없으므로 확장이 바로 붙여(`attached:true`, `transferred:true`) 부모와 같은 상태로 알리고, 붙이지 못하면 물려받지 않는다. Lair 가 연 탭의 자식도 부모가 붙어 있고 Lair 와 연결돼 있으면 만들어지는 대로 확장이 붙인다(새 탭 주소가 `Page.windowOpen` 의 주소와 다르거나 1초가 지나도 알 수 없어 시간으로만 맞춘 탭은 사용자가 연 탭일 수 있어 Lair 의 첫 명령 때 붙인다. 아래 '대화상자'의 새 창 때문. 붙기 전에 먼저 `attached:false` 로 알리고 붙으면 다시 알릴 수 있으며, 붙지 못해도 물려받기는 그대로다. 0.1.0 은 Lair 의 첫 명령 때 붙인다). 새 탭 주소가 브라우저 안쪽 주소(`http`·`https`·`about:blank`·`data`·`blob` 가 아닌 것, 예: 새 탭 화면 `chrome://newtab/`)면 물려받지 않는다. 연 탭은 붙어 있는 부모가 보낸 CDP `Page.windowOpen`(1초 안, 주소가 같은 것 먼저)으로 정한다. 주소가 같은 것이 없어 1초 끝에 시간으로만 맞출 때는, 그 탭이 생기고 0.5초가 지나 온 것(제 탭이 아직 안 생겼을 수 있다)과 아직 대기 중인 다른 새 탭이 더 가까운 때에 생긴 것(그 탭의 것일 수 있다)은 가져가지 않는다. 크롬 `openerTabId` 는 연 페이지가 아니라 그때 활성 탭을 가리키므로(배경 탭의 `window.open`) 부모가 붙어 있지 않아 `Page.windowOpen` 을 받을 수 없을 때만 쓴다.
- 연 탭 번호(`TabInfo.openerTabId`): 위 방법으로 붙어 있는 부모의 `Page.windowOpen` 과 주소까지 같게 맞춘 새 탭이면(주소가 달라 시간으로만 맞춘 것은 다른 탭의 것일 수 있어 넣지 않는다. 붙지 않은 탭과 붙은 탭이 1초 안에 같은 주소를 열면 엇갈릴 수 있다 — 크롬 확장 API 로는 실제로 연 페이지를 알 수 없어 물려받기와 같은 한계다), 물려받기 여부와 관계없이 그 부모 `tabId` 를 `tabs.list`·`tabs.updated` 의 탭에 넣고, 맞춘 직후 `tabs.updated` 를 한 번 보낸다. 크롬 `openerTabId` 로만 짐작한 탭, 손으로 연 탭, 부모가 붙어 있지 않던 탭에는 없다. 부모가 닫혀도 값은 남고, 자식 탭이 닫히면 지운다. 확장을 다시 불러오거나 업데이트하면 그 전 탭들의 값은 사라진다. Lair 는 이 값이 있으면 여러 부모 후보 가운데 그 부모의 자식으로 따라가고, 없으면(옛 확장 포함) 자기 방법으로 판단한다.
- 넘긴 탭: `tab.attach` 에 `conversation` 을 주면 사용자 탭을 그 대화로 넘긴 탭(`transferred:true`)으로 적는다. Lair 는 그 대화에만 이 탭을 쓰게 하고, 사용자 탭이라 닫지 않는다. `tab.detach` 나 디버거 분리(사용자가 표시줄의 "취소"나 팝업의 "연결 끊기")면 넘김 표시를 지운다. 대화로 넘기는 흐름은 2.9 `share`(kind `page`)에서 시작한다.
- `tabs.list` 에 예전 시험판이 보내던 `conversation`·`title` 은 무시한다.

대화상자(alert·confirm·prompt·beforeunload):
- 붙은 탭에 대화상자가 열리면 확장은 이벤트 `page.dialogOpening { tabId, type, message, defaultPrompt? }`(글은 앞 200자)를 보내고, 닫힐 때까지 `TabInfo.dialog` 에 같은 값을 둔다.
- 대화상자가 열린 동안 그 탭의 다른 페이지 명령은 바로 `dialog_open` 오류로 끝난다(대화상자 때문에 멈춰 기다리던 명령도 그 오류로 풀린다). Lair 는 `page.dialog` 로 닫은 뒤 다시 부른다. `page.dialog` 는 대화상자를 닫는 데서 끝나고 그 뒤 페이지 실행을 기다리지 않는다.
- 새 창의 대화상자: 크롬은 대화상자가 뜨는 순간 이미 붙어 있는 디버거에만 그것을 넘긴다. 그래서 확장은 Lair 가 연 탭이나 넘긴 탭이 `Page.windowOpen` 을 보낸 뒤 1초 안에 생긴 새 탭을 주소를 기다리지 않고 바로 붙이고, 그 탭의 자식이 아니거나 시간으로만 맞춘 것이면 뗀다(그 사이 Lair 가 명령을 보낸 탭은 떼지 않는다). Lair 와 연결돼 있지 않으면 이렇게 먼저 붙이지 않는다. 연 탭이 정해질 때까지(길어야 1초)는 그 탭의 대화상자를 알리지 않고, 정해지면 그때 알린다. 붙는 도중에 대화상자가 열리면 붙은 것으로 치고 위와 같이 알린다.
- 붙기 전에 이미 떠 있던 대화상자(예: 페이지가 빈 새 창을 열고 같은 실행 안에서 그 창에 `alert` 를 씀. 붙기가 먼저 끝나면 위처럼 전달되기도 한다)는 `page.dialogOpening` 도 `page.dialog` 도 되지 않고 브라우저 창에서만 답할 수 있다. 이때 붙이기는 페이지가 25초 동안 아무 답이 없으면 `attach_failed`(data `{ reason: "page_blocked" }`)로 끝난다. 페이지가 오래 바쁜 때도 같은 오류라, Lair 는 "브라우저에서 그 탭에 떠 있는 창이 있는지 보라"고 안내할 수 있다. 탭은 `tabs.list` 에 그대로 있다. 같은 출처로 연 새 창은 연 탭과 한 프로세스를 쓰므로 대화상자가 떠 있는 동안 연 탭의 페이지 실행도 멈춘다(크롬 동작).

콘솔:
- 확장은 탭에 처음 `page.console` 이 올 때 그 탭의 콘솔 받기를 켠다(CDP `Runtime.enable`. 붙일 때마다 켜지 않는 까닭: 페이지가 디버거를 알아채는 대표 신호이고 모든 로그 값이 넘어와 무겁다). 그래서 첫 `page.console` 은 빈 목록일 수 있고, 그 뒤 쌓인 줄(`log: …`, `error: …` 꼴, 한 줄 1000자, 탭마다 최근 100줄)을 직전 읽기 뒤 것만 준다. Lair 는 탭을 쓰기 시작할 때 한 번 불러 두면 된다. 디버거가 떨어졌다 다시 붙으면 다시 켠다.

다운로드:
- 페이지 명령(`page.*`)에 `turnId`(Lair 의 요청 번호, 문자열)를 함께 보내면 확장은 그 탭에서 그 뒤 시작한 다운로드(CDP `Page.downloadWillBegin`·`Page.downloadProgress`)에 그 값을 적는다. `tabs.list` 에 `downloadsFor: <turnId>` 를 주면 그 값이 적힌 다운로드(탭마다 최근 50개, `state` 는 `inProgress`·`completed`·`canceled`)를 `TabInfo.downloads` 로 준다. 파일 위치는 주지 않는다(브라우저 다운로드 폴더).

창 좌표: `window.ensure` 의 `left`·`top`·`focused`(2.8)는 Lair 가 정한다(Lair 는 작업 영역 오른쪽 절반을 준다). 좌표는 창을 새로 만들 때만 쓴다.

이벤트(확장→Lair): `tabs.updated {tab}`, `tabs.removed {tabId}`, `tab.detached {tabId, reason}`(사용자가 디버깅 표시줄의 "취소"나 확장 팝업 목록의 "연결 끊기"를 누르면 reason `canceled_by_user` — 팝업 끊기는 확장이 스스로 디버거를 떼므로 크롬 분리 이벤트가 없어 확장이 직접 보내며, 옛 확장 팝업에는 이 단추가 없다, 확장을 다시 불러온 뒤 붙임이 되살아난 탭을 다시 붙이지 못하면 `reattach_failed`), `tabs.activated {tabId, windowId, previousTabId?, byLair}`.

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
| `page.read` | `{ tabId, maxChars?: number(기본 40000), includeHidden?: false, selector?: string }` | `PageRead` (아래). `selector` 는 아래 |
| `page.screenshot` | `{ tabId, format?: "jpeg"\|"png"(기본 jpeg), quality?: 0-100(기본 70), fullPage?: false, maxWidth?: 1600 }` | `{ data: base64, format, width, height, documentId }` |
| `page.click` | `{ tabId, ref?: string, x?: number, y?: number, button?: "left"\|"right"\|"middle", clickCount?: 1 }` | `{}` |
| `page.type` | `{ tabId, ref?: string, text: string, clear?: boolean, expectField?: { type?: string, autocomplete?: string } }` | `{}` — ref 있으면 그 요소에 초점 후 `Input.insertText`. `clear:true` 는 글 넣기 전에 그 칸의 기존 값을 지운다(아래). 날짜·시각·색·범위 칸은 값으로 넣고 다시 읽어 확인한다(아래) |
| `page.upload` | `{ tabId, ref: string, files: string[] }` | `{}` — 아래 '파일 올리기' |
| `page.select` | `{ tabId, ref: string, values: string[], expectField?: { type?: string, autocomplete?: string } }` | `{ selected: string[] }` — 아래 '목록 고르기' |
| `page.press` | `{ tabId, key: string, modifiers?: ("Alt"\|"Control"\|"Meta"\|"Shift")[] }` | `{}` — 키 이름은 DOM `KeyboardEvent.key` |
| `page.scroll` | `{ tabId, ref?: string, dx?: number, dy?: number }` | `{}` |
| `page.hover` | `{ tabId, ref?: string, x?, y? }` | `{}` |
| `page.evaluate` | `{ tabId, expression: string, awaitPromise?: true }` | `{ value: any }`(JSON 가능 값만) |
| `page.wait` | `{ tabId, ms?: number, text?: string, ref?: string, timeoutMs?: 10000 }` | `{ matched: boolean }` |
| `page.signals` | `{ tabId }` | `PageSignals` (2.7) |

좌표 `x,y` 는 페이지 CSS 픽셀(뷰포트 기준). `ref` 와 좌표가 둘 다 오면 `ref` 우선.

- `page.read` 의 `selector`(hello capabilities `readSelector`): 주 문서에서 `document.querySelector(selector)` 로 찾은 첫 요소 하나만 읽는다. `text` 는 그 요소의 글(`includeHidden` 이면 `textContent`, 아니면 `innerText`), `elements` 는 그 요소와 그 안의 요소(안에 있는 그림자 루트 포함)만 준다. ref 는 언제나처럼 읽을 때마다 새로 매기므로 그 전 읽기의 ref 는 범위 밖 것도 모두 무효가 된다. 범위 읽기의 ref 번호는 그 문서에서 이미 내준 번호 다음부터 매겨, 전체 읽기에서 받은 옛 ref(`e1` 등)가 범위 안 다른 요소를 가리키지 않고 `ref_not_found` 가 된다. 전체 읽기는 늘 `e1` 부터 다시 매기므로, 범위 읽기 뒤의 전체 읽기에서는 범위 읽기의 옛 ref 가 다른 요소를 가리킬 수 있다(읽은 뒤에는 그 읽기의 ref 만 쓴다). 신호(`signals`)는 범위와 상관없이 페이지 전체를 본다. 셀렉터 문법이 틀리면 `bad_params`, 맞는 요소가 없으면 `ref_not_found`(data `{ selector }`, 오류 글 한도에서 자름). 그림자 루트 안이나 iframe 안 요소는 찾지 않는다. `readSelector` 가 없는 옛 확장은 `selector` 를 모르는 필드로 무시하고 페이지 전체를 주므로 Lair 는 `readSelector` 가 있을 때만 보낸다.
- `page.screenshot` 의 그림은 CSS 픽셀 기준이다(고해상도 화면에서도 `width` 는 보이는 화면 전체(스크롤 막대 포함)의 CSS 폭, `maxWidth` 넘으면 줄임). 보이는 화면 찍기(`fullPage` 아님)는 `Page.captureScreenshot` 에 `clip` 을 주지 않고 화면 그대로 찍은 뒤 확장 안에서 줄인다. `clip`(특히 `scale` 이 1 보다 작은 것)은 크롬이 찍는 동안 화면 흉내(emulation)를 걸어 탭 화면이 한순간 줄어 보일 수 있어서다(2026-12-19). 줄일 필요가 없으면(기기 배율 1, 한도 안) 받은 바이트를 그대로 준다. `fullPage:true` 는 뷰포트 밖까지 그려야 해서 `clip`·`captureBeyondViewport` 를 쓰되 `clip.scale` 은 늘 1 이고, 기기 픽셀로 받은 그림을 확장 안에서 CSS 픽셀(`maxWidth` 안)로 줄인다(`scale` 이 1 보다 작으면 찍는 동안 탭 화면이 왼쪽 위로 쪼그라들어 보였다, 2026-12-30). `clip` 좌표는 CSS px 에 브라우저 확대 배율(`chrome.tabs.getZoom`)을 곱한 값이다(안 곱하면 150% 확대에서 페이지의 2/3 만 찍힌다). 한 번에 찍는 조각은 가로·세로 각각 16384 기기 픽셀 이하다(넘으면 크롬이 앞부분을 되풀이해 그린다): 더 긴 페이지는 조각으로 나눠 찍어 이어 붙인다. 결과 그림의 한 변은 65500(JPEG 한계), 넓이는 268435456 픽셀을 넘지 않는다(넘으면 비율대로 줄임). 찍는 동안 그 탭의 화면 스트림 프레임은 Lair 로 보내지 않는다(2.6). 찍는 동안 탭 화면에는 찍는 조각의 시작 부분이 잠깐 보인다(아래로 스크롤해 둔 페이지는 맨 위가, 나눠 찍는 긴 페이지는 조각마다 그 시작 부분이 스친 뒤 제자리로 돌아온다). 크롬의 전체 찍기 방식이라 확장에서 없앨 수 없다. 같은 탭의 `page.screenshot` 은 한 번에 하나씩 온 순서대로 찍는다(겹쳐 찍으면 조각이 섞이고 화면 스트림이 멈춘 채 돌아오지 않았다, 2026-12-30). 찍는 중 주 프레임이 새 문서로 넘어가면 그 찍기에 1초만 더 주고, 답이 없으면 `cdp_error` 로 끝낸다(크롬이 끝내 답하지 않을 때가 있고, 끝나기 전에 다음 찍기를 시작하면 조각이 섞였다). 나눠 찍는 중이었으면 답이 와도 `cdp_error` 다(두 문서가 섞인다). 조각 한도 16384 는 그래픽 장치에 달려 있어, 크롬을 SwiftShader 로 띄우면 긴 페이지가 깨진다(GPU·`--disable-gpu` 에서는 정상).
- 숨은 탭 입력: `page.click`·`page.hover`·`page.press`·`page.type`, 그리고 `dx`·`dy` 가 있는 `page.scroll` 은 그 탭 문서가 `document.visibilityState` `"visible"` 이 아니면 첫 문서 확인 뒤 바로 `tab_hidden` 으로 거절한다(위치 잡기·초점·지우기·포인터 표시 전). 크롬은 화면에 안 그려지는 탭(창의 뒤 탭, 최소화 창)에 보낸 CDP 마우스·키 입력을 5초쯤 붙잡았다가 버리고 명령은 성공으로 끝나서, 거짓 성공을 막는다(맥 CfT 159 실측 2026-12-19: 보이는 창의 뒤 탭에서 클릭·키 모두 안 감, headless 는 5초 늦게 감). Lair 는 `reason` 이 `"hidden"`(창의 뒤 탭)이고 Lair 창 탭이면 `tabs.activate`(`by:"agent"`) 뒤, `"minimized"` 이거나 `"unknown"`(앞 탭인데 안 그려짐, 다른 창에 가려진 창 등)이면 `window.show` 뒤 다시 부른다. `reason` 이 없는 판(같은 날 먼저 나간 것)은 `"unknown"` 으로 본다. 사용자 창 탭은 사람에게 맡긴다. 사람 입력(`input.*`)과 DOM 으로 하는 `page.select`·`page.upload` 는 이 확인을 하지 않는다.
- `page.type` 의 값형 칸: `input` 의 `type` 이 `date`·`time`·`datetime-local`·`month`·`week`·`color`·`range` 면 글자 입력(`Input.insertText`)이 들어가지 않으므로(빈 칸인데 성공으로 보고하던 결함, 2026-12-19) `text` 를 칸의 값으로 바꿔 넣는다. 흔한 적기는 HTML 값 꼴로 고친다: `2:30 PM`·`오후 2:30` → `14:30`, `2026/1/5`·`2026. 1. 5.` → `2026-01-05`, `2026-12-19 08:15` → `2026-12-19T08:15`, `2026.3` → `2026-03`, `2026w7` → `2026-W07`, `#ABC` → `#aabbcc`(`src/compute/input.ts` `fieldValue`). 넣기 전에 같은 `type`·`min`·`max`·`step` 의 떨어진 `input` 에 먼저 넣어 브라우저가 지킬 값을 얻는다. 브라우저가 비울 값(틀린 날짜·시각), 범위 칸에서 반올림하거나 자를 값, 색 칸에서 바꿀 값이면 칸을 건드리지 않고 `bad_params`. 브라우저가 제 꼴로 고쳐 적는 값(`2026-12-19 08:15:00` → `2026-12-19T08:15`)은 고친 꼴로 넣는다. 값은 `clear` 처럼 원형 `value` 설정으로 넣고 `input`·`change` 이벤트를 낸 뒤 다시 읽는다. `clear` 와 상관없이 기존 값을 바꾼다(`clear:true` 라도 먼저 비우지 않는다). 다시 읽은 값이 넣은 값과 다르면(페이지가 되돌렸으면) `bad_params`. 두 경우 모두 data `{ type, expected, value }`(`expected` 는 고친 `text`, `value` 는 칸에 지금 있는 값, 오류 글 한도에서 자름). 페이지가 되돌린 값은 다시 바꾸지 않는다. 고친 `text` 가 빈 글이면 아무것도 넣지 않고 `{}`(빈 글 `insertText` 와 같음, `clear:true` 면 이미 지웠음). 꺼진(`disabled`, 꺼진 `fieldset` 안 포함) 칸이나 읽기 전용(`readonly`) 칸에는 글 칸이든 값형 칸이든 아무것도 하지 않고 `bad_params`(사람도 못 넣는 칸). 글 칸(`text` 등)은 페이지가 글을 고쳐 적는 일(입력 틀, 글자 수 제한)이 흔해 다시 읽어 비교하지 않는다.
- `page.type` 의 `clear:true`: `input`·`textarea` 는 값을 빈 값으로 바꾸고 `input` 이벤트를 낸다. 값은 요소 원형(prototype)의 `value` 설정으로 바꿔서, 요소에 값 추적을 걸어 두는 페이지 프레임워크(React 등)도 바뀐 것으로 알아본다(`text:""` 면 빈 값이 그대로 상태가 된다). 빈 값을 받지 않는 칸(`range`·`color` 등)은 브라우저 규칙대로 기본값이 된다. 값형 칸(위)은 앞뒤 공백을 뺀 `text` 가 빈 글이 아니면 지우지 않는다: 값 넣기가 통째로 바꾸므로, 넣지 않은 값(`bad_params`)이면 그 전 값이 그대로 남는다(지운 뒤 거절해 앞 값이 사라지던 결함, 2026-12-19). `contenteditable` 은 전체 선택 뒤 `delete` 편집 명령. 그 밖의 요소는 지우지 않고 초점만 옮긴다. ref 없이 `clear:true` 면 지금 초점 요소에 같은 규칙.
- 파일 올리기(`page.upload`, hello capabilities `upload`): ref 요소가 `input[type=file]` 이 아니면 `bad_params`, ref 를 못 찾으면 `ref_not_found`. CDP `DOM.setFileInputFiles` 로 그 칸의 파일 목록을 `files` 로 바꾼다(이전 선택은 대체, 브라우저가 `input`·`change` 이벤트를 낸다). `files` 는 로컬 절대 경로 문자열 배열이고 Lair 가 검사해 만든 임시 사본을 준다. 확장은 경로를 검사·읽지 않는다(크롬이 그 경로를 그대로 쓴다). 배열이 아니거나, 비었거나, 문자열이 아닌 값이 있으면 `bad_params`(빈 배열은 크롬에서 아무 일도 안 일어나 거절한다). `multiple` 이 없는 칸에 두 개 이상, 폴더 칸(`webkitdirectory`)도 바꾸기 전에 `bad_params`(크롬이 첫 경로만 쓰거나 폴더로 읽어서). 이미 같은 경로의 파일이 골라져 있으면 크롬은 `input`·`change` 대신 `cancel` 만 낸다(Lair 는 매번 새 임시 사본을 주므로 보통 생기지 않는다). 확장에 파일 URL 접근이 없으면 hello 에 `upload` 가 없고, 그래도 부르면 크롬 거절이 `cdp_error` 로 온다. 포인터 표시(2.6)는 없다. 화면에서 숨긴 파일 칸(꾸민 단추 뒤에 감춘 흔한 모양)도 `page.read` 가 ref 를 준다(아래 `PageRead` `hidden`). 크기가 없거나 숨긴(`display:none`·`visibility:hidden`) 요소의 ref 로 `page.click`·`page.hover`·`page.scroll` 을 부르면 `bad_params` 다(그 좌표에는 다른 요소가 있어서). 투명하게 겹친 칸(`opacity:0`)은 자리가 있어 누를 수 있다.
- 목록 고르기(`page.select`, hello capabilities `select`): ref 요소가 `select` 가 아니거나 꺼져 있으면(`disabled`) `bad_params`, 못 찾으면 `ref_not_found`. `values` 가 배열이 아니거나, 비었거나, 문자열이 아닌 값이 있으면 `bad_params`. 각 값은 option 의 `value` 와 같거나, 앞뒤 공백 빼고 연속 공백 하나로 줄여서 목록에 보이는 이름(`label` 속성, 없으면 글) 또는 option 글과 같으면 맞는다. 꺼진 option(`disabled`, 꺼진 `optgroup` 안 포함)은 고르지 않는다. `multiple` 칸은 맞는 option 을 모두 고르고 나머지 켜진 option 은 해제한다(꺼진 option 의 선택 상태는 그대로). `multiple` 이 아닌 칸은 하나를 고르면 브라우저가 이전 선택(꺼진 안내 option 포함)을 해제한다. `multiple` 이 아니면 `values` 순서로 처음 맞는 하나만 고른다. 맞는 것이 하나도 없으면 아무것도 바꾸지 않고 `{ selected: [] }`. 바꿨으면 `input`·`change` 이벤트를 낸다(사람이 고를 때처럼 버블). 결과 `selected` 는 바꾼 뒤 골라진 option 들의 `value` 다. 포인터 표시(2.6)는 `click` 으로 그 칸 가운데.

실행 직전 문서 확인(엉뚱한 문서에 명령이 가지 않게):
- `page.read`·`page.screenshot`·`page.navigate` 결과에 `documentId: string` 이 붙는다. 그 탭 주 프레임의 지금 문서 표시(CDP 주 프레임 `loaderId`)다. `page.navigate` 는 새 문서면 그 탐색의 `loaderId`, 같은 문서 안 이동이면 지금 값을 준다. 새 문서를 읽으면(탐색·새로고침·리다이렉트) 바뀌고, 같은 문서 안 이동(`pushState`·`#해시`)에는 안 바뀐다. 읽기·찍기 전에 값을 잡으므로 그사이 문서가 바뀌면 다음 확인이 실패하는 쪽으로 틀린다.
- `page.click`·`page.hover`·`page.scroll`·`page.type`·`page.press`·`page.evaluate`·`page.upload`·`page.select` 는 `expectOrigin?: string`(예 `https://example.com`, 주 프레임 URL 의 origin)·`expectDocumentId?: string` 을 받는다. 주면 확장이 페이지를 바꾸는 첫 단계 직전(ref 위치 잡기·초점·지우기보다 먼저)에 확인하고, AI 포인터 이동(2.6)이 있는 명령은 그 뒤 실제 입력 직전에 한 번 더 확인한다(`page.type` 은 지우기·초점 뒤 글 넣기 직전). 첫 확인에서 다르면 아무것도 하지 않고 `document_changed`. 두 번째 확인에서 다르면 입력은 보내지 않지만 그 전에 한 일(초점 옮기기, `clear:true` 로 지운 것, 포인터 이동의 마우스 이동 이벤트)은 되돌리지 않는다. 확인은 입력을 보내기 직전 한 번이라 여러 단계 입력(보조키 누른 뒤 본키 등) 도중 문서가 바뀌는 것은 막지 못한다. 둘 다 안 주면 확인하지 않는다(추가 비용 없음).
- Lair 는 승인·판정에 쓴 문서의 `documentId`(또는 승인한 origin)를 보내면 된다. 리다이렉트로 다른 출처에 간 경우도 여기서 걸린다.

실행 직전 칸 확인(`expectField`, hello capabilities `field`, 글·선택이 엉뚱한 칸에 들어가지 않게):
- `page.type`·`page.select` 는 `expectField?: { type?: string, autocomplete?: string }` 를 받는다. Lair 가 승인·판정에 쓴 `PageRead` 요소의 `type`·`autocomplete` 를 그대로 보내면 된다. 객체가 아니거나 두 값 중 문자열 아닌 것이 있으면 `bad_params`, 다른 키는 무시한다.
- 비교 규칙은 `PageRead` 와 같다: `type` 은 `input` 요소의 type 문자열을 소문자로(공백은 그대로), 그 밖의 요소이거나 문자열이 아니면 빈 값. `autocomplete` 는 속성을 앞뒤 공백 빼고 300자에서 자른 뒤 연속 공백 하나로 줄인 소문자(`PageRead` 처럼 200자에서 자르고 끝 공백을 뺌), 없으면 빈 값. 보낸 값도 같은 규칙으로 정리해 비교하므로 `PageRead` 값을 그대로 보내면 맞는다. 준 필드만 비교하므로 `PageRead` 에 없던 필드는 빼고 보내고, 빈 문자열은 '그 값이 없어야 함'이다.
- 대상: ref 가 있으면 그 요소, `page.type` 에 ref 가 없으면 지금 초점 요소(그림자 루트 안까지). ref 없이 초점 요소가 없으면 `field_changed`(값은 빈 문자열).
- 확인 두 번: 첫 확인은 ref 요소를 찾는 같은 페이지 스크립트 안에서 위치 잡기·초점·지우기보다 먼저 한다. 두 번째는 실제 입력 직전, 두 번째 문서 확인(`expect*`) 바로 뒤에 한다(`page.type` 은 `Input.insertText` 직전, `page.select` 는 고르는 페이지 스크립트 안에서 바꾸기 전). 두 번째 확인은 첫 확인이 본 바로 그 요소여야 한다(같은 ref 를 단 복제·교체 요소는 다른 요소다). `page.type` 은 두 번째 확인에서 초점도 본다: ref 가 있으면 초점이 아직 그 요소(또는 그 안, 그림자 루트 포함)에 있는지, ref 가 없으면 초점 요소가 첫 확인 때와 같은 요소인지.
- 다르면 `field_changed`, data `{ type, autocomplete }` 는 확인한 요소의 지금 값(없으면 빈 문자열, 각 값은 오류 글 한도에서 자름), 초점이 다른 데로 옮겨 갔으면 `focusMoved: true` 가 붙는다. 첫 확인에서 다르면 아무것도 하지 않는다. 두 번째에서 다르면 글·선택은 보내지 않지만 그 전에 한 일(초점 옮기기, `clear:true` 로 지운 것, 포인터 이동의 마우스 이동 이벤트)은 되돌리지 않는다(문서 확인과 같다). 두 번째 확인에서 ref 요소가 없어졌거나 다른 요소로 바뀌었으면 `ref_not_found`.
- 남는 틈: `page.type` 의 두 번째 확인과 `Input.insertText` 사이 CDP 왕복 한 번. 이 확인은 페이지가 바뀌어 엉뚱한 칸에 들어가는 것을 막고, 페이지 스크립트가 일부러 속이는 것(확인 표시를 다른 요소로 옮기기)은 막지 못한다(그런 페이지는 입력 뒤 값을 옮길 수도 있다). `expectField` 를 안 주거나 빈 객체면 확인하지 않는다(추가 비용 없음).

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
- `meta.deviceWidth/Height`·`offsetTop` 은 입력(`Input.dispatchMouseEvent`)과 같은 CSS 픽셀이다. CDP screencast 는 이 값을 DIP 로 주고 브라우저 확대(Ctrl+더하기, `chrome.tabs.setZoom`)만큼 부풀리므로, 확장이 `chrome.tabs.getZoom`·`tabs.onZoomChange` 로 아는 그 탭의 확대 배율로 나눠 보낸다(150% 에서 나누지 않으면 Lair 클릭이 1.5배 밀렸음, 2026-12-19). 페이지 안 핀치 확대는 그대로 `pageScaleFactor` 로 간다. 확대를 바꾸는 순간 이미 오던 프레임 한두 장은 새 배율로 나뉘어 잠깐 어긋날 수 있다.
- 끊김 대체: 1.5초 동안 프레임이 없고 탭이 살아 있으면 확장이 `Page.captureScreenshot`(jpeg) 을 1초 간격으로 보내고 `source:"screenshot"` 표시. 단 이 스트림이 이미 프레임(screencast 든 screenshot 이든)을 하나라도 보냈고 페이지가 보이는 중(`document.visibilityState` 가 `"visible"`)이면 찍지 않는다. 크롬은 바뀐 것이 없으면 screencast 프레임을 보내지 않으므로 마지막 프레임이 그대로 지금 화면이다(가만히 있는 탭을 1초마다 찍던 것을 2026-12-19 에 없앰). 보이는지 묻는 일(`Runtime.evaluate`)도 스크린샷 시도와 같이 세어, 시간 안에 답이 없으면 실패로 친다(메인 스레드가 막힌 페이지는 그래서 그대로 `stalled` 로 간다). `stalled` 를 보낸 뒤에는 보이는 페이지라도 한 장 찍어 Lair 가 다시 화면을 받게 한다. 대체 그림은 `page.screenshot` 처럼 `clip` 없이 찍어 `maxWidth`·`maxHeight` 안의 CSS 픽셀로 줄이고, `meta.deviceWidth/Height` 는 그 그림이 보여 주는 화면 전체(스크롤 막대 포함)의 CSS 크기다. 숨은 탭·최소화 창에서 둘 다 멈추면 `screencast.stalled {streamId, reason:"hidden"|"minimized"|"unknown"}` 이벤트를 보낸다. Lair는 "크롬 창이 가려져 화면이 멈췄어" 를 표시하고 `window.show` 를 부를 수 있게 한다.
- 전체 페이지 찍기 중: `page.screenshot` `fullPage:true` 를 찍는 동안 크롬이 내는 screencast 프레임은 페이지 전체를 좁은 띠로 그린 그림이라(2026-12-30 실측), 확장은 그 탭의 프레임을 ack 만 하고 버리며 스크린샷 대체와 `screencast.stalled` 판정도 쉰다. 찍기가 끝나면(실패 포함) 300ms 뒤 이어 보낸다(띠 프레임이 늦게 올 때가 있다). 버린 프레임이 있으면 Lair 의 마지막 그림이 지금 화면이 아닐 수 있으므로, 찍은 뒤 1.5초 동안 새 프레임이 없으면 보이는 페이지라도 끊김 대체로 한 장 찍는다.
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
- 입력 실패(확장→Lair 이벤트 `input.failed {tabId, streamId}`): 확장이 `input.*` 를 디버거로 넣지 못하면(디버거 붙이기 실패, CDP 오류, 열린 대화상자로 `dialog_open` 등) 보낸다. `streamId` 는 그 입력을 받았을 때 그 탭의 현행 `screencast.start` 응답 번호다. 그때 그 탭에 Lair 가 받은 스트림이 없으면 보내지 않는다(콘솔 경고만). 실패하면 그때 그 탭에 쌓여 있던 나머지 입력도 버린다(실패 뒤에 도착한 입력은 다시 넣어 보고, 또 실패하면 이벤트가 또 온다). 합쳐진 move 는 마지막 move 를 받았을 때의 스트림 번호를 쓴다. 탭 닫힘·분리·연결 끊김으로 취소된 입력은 실패로 보내지 않는다(그때는 `tabs.removed`·`tab.detached`·`screencast.ended` 가 온다). Lair 는 이 이벤트를 받으면 그 스트림의 보기 칸 조작을 멈추고, 사람이 탭을 다시 고르면 다시 시도한다. 판 1 안에서 더한 이벤트라 옛 확장은 보내지 않는다(실패를 알 수 없다).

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
| `window.ensure` | `{ width?: 1280, height?: 800, left?: number, top?: number, focused?: boolean }` | `{ windowId }` — Lair 전용 창(일반 창, 기본 초점 안 뺏음, focused면 기존 창도 복원하고 앞으로, 탭 묶음 "Lair" 색 파랑) 이 없으면 만든다 |
| `window.show` | `{ windowId }` | `{}` — 최소화 풀기와 창 포커스(화면 스트림 끊김 대응, 사람에게 넘겨받기 때 `tabs.activate {by:"user"}` 다음에 부름) |

- AI 가 여는 탭은 이 전용 창에 연다(사용자 창의 활성 탭을 빼앗지 않게, 숨은 탭 그리기 멈춤 피하려고). 전용 창 탭은 탭 묶음 "Lair" 에 넣는다.
- 사용자 탭을 붙인 경우 그 탭은 그 자리에 둔다.

### 2.9 Lair 대화로 보내기(확장→Lair)

사람이 크롬에서 고른 것을 Lair 대화로 보낸다. 확장은 모아서 보내기만 하고, 어느 대화로 보낼지 고르기·입력창에 넣기(바로 실행하지 않음)·큰 글을 파일로 바꾸기는 Lair 가 한다.

| method (확장→Lair, 요청) | params | result |
|---|---|---|
| `share` | `Share` | `{}` |

```ts
type Share = {
  kind: "selection" | "image" | "link" | "page" | "screenshot";
  tabId: number; url: string; title: string;      // 보낸 탭. url 에서 사용자 정보(user:pass@)는 지운다
  markdown?: string;                              // selection: 고른 부분을 마크다운으로(최대 200000자)
  heading?: string;                               // selection: 고른 곳 앞의 가장 가까운 제목(h1~h6) 한 줄
  truncated?: boolean;                            // markdown 을 자름
  link?: { url: string; text: string };           // link: 링크 주소와 글
  image?: { mime: string; data: string;           // image·screenshot: 파일 내용 base64
    width: number; height: number; alt?: string; src?: string };  // src: 원래 이미지 주소(data: 면 없음)
};
```

- 들어오는 곳: 페이지 오른쪽 클릭 메뉴(고른 글·이미지·링크·이 페이지·보이는 화면 캡처 보내기. 크롬이 확장 이름 아래로 묶는다), 단축키(기본 `Alt+Shift+L`, 고른 글이 있으면 selection, 없으면 page), 팝업 "이 페이지 보내기" 버튼(page). 메뉴는 `http`·`https` 페이지에만 보인다.
- selection: 고른 부분을 제목·문단·목록·표·링크·강조·코드 블록을 살린 마크다운으로 바꾼다. 입력칸·글상자·선택 상자의 값과 비밀번호 칸은 넣지 않고, 스크립트·스타일은 뺀다. 고른 곳이 하위 프레임 안이라 읽지 못하면 브라우저가 준 고른 글(서식 없음)을 보낸다. Lair 는 약 2만 자가 넘으면 파일로 붙인다.
- image: 이미지 파일 그 자체. 페이지가 이미 받은 것을 쓰고(CDP `Page.getResourceContent`), 없으면 그 페이지 권한으로 다시 받는다. 긴 변이 1568px 를 넘으면 그 안으로 줄이고, 줄였거나 `png`·`jpeg`·`gif`·`webp` 가 아니면 `png`(원본이 `jpeg` 면 `jpeg`)로 다시 만든다. `image.data`(base64) 는 500만 자(파일 약 3.75MB)를 넘지 않는다. 원본이나 다시 만든 파일이 넘으면 `jpeg`(품질 0.85, 그래도 넘으면 0.7)로 다시 만들고, 그래도 넘으면 보내지 않는다(팝업에 실패). screenshot 도 같다. `alt` 는 그 이미지 요소의 대체 글(찾으면). SVG 처럼 그림으로 풀 수 없는 것은 보내지 못한다.
- link: 링크 주소와 그 링크 글.
- page: 본문은 보내지 않고 제목·주소만 보낸다. Lair 는 대화를 정한 뒤 `tab.attach { tabId, conversation }`(2.4)으로 그 탭을 그 대화로 넘긴다.
- screenshot: 지금 보이는 화면(`Page.captureScreenshot` png)을 image 와 같은 규칙으로 줄여 보낸다.
- 쿠키·저장된 비밀번호·비밀번호 칸 값은 어느 kind 로도 보내지 않는다.
- selection·image·link·screenshot 은 페이지를 읽으려고 그 탭에 디버거를 잠깐 붙였다 뗀다(이미 붙어 있으면 그대로 쓴다). 그동안 크롬 "디버깅 중" 표시줄이 잠깐 보인다.
- Lair 는 고른 대화의 입력창에 넣은 뒤 `{}` 로 답한다. 사람의 선택은 기다리지 않고, 확장의 제한 10초 안에 답한다(Lair 는 8.5초 안에 끝내지 못하면 9초 안에 `share_failed`, 늦게 열린 대화에는 넣지 않음). Lair 가 받거나 넣지 못하면 `share_failed`(message 는 사람용)로, 작업 폴더가 아직 준비되지 않았으면(없음·문제 있음·재시작 대기 등) `lair_not_ready` 로 답한다. 확장은 오류 코드로만 가르고 message 는 읽지 않는다. `lair_not_ready` 면 팝업은 Lair 창에서 작업 폴더를 확인하라고 안내하고, 그 밖의 모르는 코드는 일반 실패로 본다. 연결이 없거나(Lair 꺼짐 등) 답이 `share_failed`·`lair_not_ready`·`unknown_method`(옛 Lair)·그 밖의 오류·시간 초과면 확장은 팝업을 열어(안 되면 툴바 아이콘 표시) 까닭을 보인다. 보낸 내용은 확장에 남기지 않는다.

## 3. 권한(확장 manifest)

`"permissions": ["debugger", "nativeMessaging", "tabs", "tabGroups", "storage", "alarms", "contextMenus"]`, 단축키용 `commands` 항목(권한 아님). `host_permissions`·`content_scripts`·`externally_connectable` 없음(CDP 로 다 한다). `contextMenus` 는 2.9 오른쪽 클릭 메뉴용이고 설치 때 경고가 없다. `chrome.debugger` 를 붙이면 크롬이 "디버깅 중" 표시줄을 띄운다 — 크롬이 강제하는 것이라 끌 수 없고, 사용자가 "취소"를 누르면 `tab.detached` 이벤트로 알린다. 확장 팝업의 붙은 탭 줄마다 있는 "연결 끊기"도 같은 일을 한다(Lair 쪽 끊기 단추가 없어도 사용자가 브라우저에서 끊을 수 있게). 표시줄을 안 띄우는 브라우저가 있어(Windows Vivaldi 8.3) 확장은 붙은 탭(팝업 "연결됨" 과 같은 목록, 확장을 다시 불러와 되살린 탭 포함)마다 툴바 아이콘에 그 탭만의 배지 `ON` 과 설명 글을 붙이고, 붙임이 풀리면(분리·닫기·끊기) 지운다. 2.9 보내기 결과 배지(`OK` 3초, 실패 `!` 는 팝업을 열 때까지)는 모든 탭에 보이고 붙은 탭에서도 `ON` 위에 먼저 보이며, 그 표시가 끝나면 붙은 탭은 다시 `ON` 이 된다. 배지는 확장 안 표시라 Lair 와 주고받는 메시지는 없다.

사용 중 표시(사람이 탭 줄과 페이지에서 Lair 가 쓰는 탭을 알아보게, 확장 안 표시라 메시지 없음, 판 1 안에서 더함): 붙은 탭(배지 `ON` 과 같은 목록)이면서 Lair 가 연결돼 있을 때(팝업 상태 `connected`)만 둔다. 붙임이 풀리거나(분리·닫기·끊기·표시줄 취소) Lair 연결이 끊기면(앱 종료·호스트 끊김, 상태 `disconnected`·`app_not_running`·`host_missing`·`update_needed`) 거둔다. `connecting` 동안은 바꾸지 않는다. 사람 조작은 막지 않는다.
- 탭 묶음: Lair 가 연 탭(2.8 전용 창의 첫 탭과 `tabs.open` 탭)만 그 창의 탭 묶음 하나(제목 `Lair`, 파랑)에 넣는다. 창마다 그 묶음은 하나이고, 없으면 만든다. 사용자가 원래 갖고 있던 탭은 공유해 붙어도 묶음에 넣거나 자리를 옮기지 않고 아래 페이지 테두리·꼬리표만 단다. 그래서 확장이 멈추거나 브라우저가 닫혀도 사용자 탭의 자리와 묶음은 그대로다. 사람이 Lair 탭을 묶음 밖이나 다른 창으로 옮기면 다시 묶지 않는다. `chrome.tabGroups` 가 없거나 거절하는 브라우저에서는 묶지 않는다. 브라우저를 다시 켜 세션 복원이 되살린 제목 `Lair` 묶음은 새 실행의 처음(시작 때와 첫 연결 때)에 풀어 둔다.
- 페이지 테두리·꼬리표: 이 확장의 디버거 세션이 있는 탭의 주 문서에 `Runtime.evaluate` 로 요소 하나(`documentElement` 의 자식, 닫힌 그림자 루트, `position:fixed`, `pointer-events:none`, `aria-hidden`)를 넣어 화면 가장자리 2px 파랑 테두리와 위 가운데 위쪽 끝에 붙은 작은 꼬리표(`Lair 사용 중`·`In use by Lair`)를 그린다. 꼬리표 글은 CSS 생성 글이라 `innerText`·`page.read` 에 섞이지 않는다. AI 가 그 탭에 입력할 때(`page.click`·`page.hover`·`page.scroll`(움직임 있을 때)·`page.type`·`page.press`·`page.select`)만 가장자리 안쪽에 은은한 빛이 서서히 켜지고(`LIMITS.markGlowInMs`), 마지막 입력 뒤 `LIMITS.markIdleMs` 가 지나면 서서히 꺼진다(`LIMITS.markGlowOutMs`). `page.click` 은 누른 자리에 물결 하나가 퍼진다(`LIMITS.markRippleMs`). 움직이는 것은 `opacity`·`transform` 뿐이라 레이아웃·다시 그리기가 없고, 입력이 없으면 움직임도 그림 갱신도 없다(반복 애니메이션 없음). 페이지가 `prefers-reduced-motion: reduce` 면 빛은 움직임 없이 켜졌다 꺼지고 물결은 없다. 사람 입력(`input.*`)에는 반응하지 않는다. 레이아웃·스크롤에 영향이 없다. 새 문서마다 다시 넣고, 확장이 `LIMITS.markRenewMs` 마다 갱신하며, 요소는 마지막 갱신 뒤 `LIMITS.markExpireMs` 가 지나면 스스로 사라진다. 확장이 거두는 경우(분리·Lair 끊김)는 바로 지우고, 확장이 지울 수 없는 끊김(디버깅 표시줄 취소, 확장 다시 불러오기·끄기)도 그 시간 안에 사라진다. 디버거가 다시 붙기 전인 되살린 탭(2.3)에는 넣지 않는다. `page.screenshot`·2.9 screenshot 보내기는 찍는 동안 숨긴다(그 순간 브라우저 창에서도 잠깐 안 보인다). 화면 스트림(2.6)과 그 대체 스크린샷에는 보인다(브라우저 창 화면 그대로라 가를 수 없다).

## 4. 연결 상태·재연결

- 확장: 시작·설치·`alarms`(1분)마다 연결 확인. 끊기면 1, 2, 4, 8 … 최대 30초 간격으로 다시 `connectNative`. `chrome.runtime.lastError` 가 "Specified native messaging host not found" 면 상태 `host_missing`(Lair 미설치·미등록) 으로 두고 확장 팝업에 "Lair를 설치하고 실행하세요" 와 내려받기 링크를 보인다.
- 확장 팝업(툴바 아이콘): 상태 `connected / app_not_running / host_missing / update_needed`, Lair 가 잡은 탭 목록, 2.9 "이 페이지 보내기" 버튼과 마지막 보내기 실패 까닭.
- Lair: 상태 `connected / extension_missing / app_only`(호스트는 있는데 확장이 안 붙음) 를 브라우저 칸·설정에 표시. 확장 없으면 설치 안내(스토어 링크, 스토어 전엔 개발판 설치 방법).
- 재연결 뒤 탭 되찾기: 연결이 끊겼다 다시 붙으면(서비스 워커 재시작, 호스트·앱 재시작) Lair 는 hello 의 `browser.instanceId` 로 같은 브라우저 프로필인지 알고, `browser.sessionId` 가 전과 같으면 전에 잡은 `tabId`·소유(대화별 탭)를 그대로 되살린다(`tabs.list` 로 아직 있는지 확인). `sessionId` 가 다르면 브라우저가 다시 켜졌거나 Lair 탭이 하나도 남지 않은 채 확장이 다시 불러와진 것이라(2.3) 전 `tabId` 는 다른 탭일 수 있으므로 전 소유를 모두 버린다. 화면 스트림은 어느 경우든 새로 연다(2.6). 확장 쪽 `lairOwned`(Lair 가 연 탭 표시)와 붙임은 브라우저가 켜져 있는 동안 유지되고, 확장을 다시 불러오거나 업데이트해도 2.3 의 방법으로 남는다.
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

- 이 문서 판 = `protocol: 1`. 필드 추가(무시 가능)는 판을 안 올린다. 뜻이 바뀌거나 필수 필드가 생기면 올린다. 받는 쪽이 이미 처리하는 경우의 범위만 바꾸는 것(예: `sessionId` 가 바뀌는 경우가 줄어듦, `tab.detached` 의 새 reason 값, 옛 확장이 일반 실패로 받는 새 오류 코드 `lair_not_ready`)은 뜻이 바뀐 것으로 보지 않고 판을 안 올린다.
- 양쪽이 이 문서와 다르게 만들어야 할 사정이 생기면, 고치기 전에 상대 쪽(Lair 저장소·이 저장소)에 알리고 문서를 먼저 고친다.

## 9. 정해지면 채울 값

- 개발판 확장 ID: `jkpjkanbkakbokpgcodgcnpjcebhiaen` (저장소 `static/manifest.json` 의 `key` 로 고정. 확인: `npm run extension-id`). `allowed_origins` 에 `chrome-extension://jkpjkanbkakbokpgcodgcnpjcebhiaen/`
- 스토어 확장 ID(2026-12-10 초안 등록으로 받음, 심사 전이라 공개 페이지는 아직 없음):
  - 크롬 웹스토어(Chrome·Brave·Chromium·네이버 웨일·Vivaldi 가 여기서 설치): `kcchknnonmbecahnfaagciofpcgfljkh` → `chrome-extension://kcchknnonmbecahnfaagciofpcgfljkh/`
  - Microsoft Edge Add-ons(CRX ID): `kfmkbmkhaoepedjfbgoedaeohipnkmfn` → `chrome-extension://kfmkbmkhaoepedjfbgoedaeohipnkmfn/` (Store ID `0RDCKFNXN46T`)
  - 호스트 매니페스트 `allowed_origins` 에는 개발판·크롬 스토어·엣지 세 ID 를 모두 넣는다(브라우저마다 같은 매니페스트를 써도 된다).
- 호스트 실행 파일 경로 규칙: (Lair 쪽이 적음)
