# Privacy Policy / 개인정보 처리방침

Lair Browser Bridge (browser extension). Last updated 2026-12-14 (December 14, 2026).

[English](#english) | [한국어](#한국어)

## English

What the extension does with data:

- It connects only to the Lair desktop app on the same computer, through the browser's Native Messaging (host `com.lair.browser_bridge`). It makes no network requests of its own and sends nothing to the developer or any other server. (The popup shows each tab's icon from the address the browser reports, the same icon the tab strip shows.)
- When the Lair app asks, it reads the tabs Lair works with: titles, URLs, favicons, page text, screenshots and the live screen. It also performs clicks and typing that Lair sends, answers page dialogs (alert, confirm, prompt) as Lair asks, and reports the page's console messages and the names of files the page downloads. This data goes only to the Lair app.
- When the user chooses "Send to Lair" (right-click menu, keyboard shortcut or popup button), it sends the chosen item to the Lair app: the selected text with the page title and URL, an image file (fetched inside the page as the page itself would load it, if the browser no longer holds it), a link, a capture of the visible screen, or the page's title and URL. Password field values and cookies are never sent, and nothing it sends is kept in the extension.
- It keeps runtime state in `chrome.storage.session` (connection status, IDs of tabs Lair opened or attached to, the Lair window ID, the ID of the Lair conversation each such tab belongs to, and the reason the last "Send to Lair" failed), which is cleared when the browser closes. In `chrome.storage.local` it keeps only a random install ID and, so Lair keeps its tabs when the extension is updated or reloaded, a copy of a random ID for the current browser run and those tab and window IDs with the browser's internal IDs for the same tabs; the copy is ignored and replaced after the browser restarts. No page content, history or personal data is stored, and nothing is synced.
- It has no analytics, no ads, no tracking and no content scripts. It does not sell or share data with third parties.

What happens after data reaches the Lair app is covered by the Lair app's own privacy policy (https://elitekid.github.io/lair-site/privacy/). For example, Lair may pass page content to an AI service the user chose in Lair.

Control: Press Cancel on the browser's "is debugging this browser" bar to detach a tab, quit Lair to stop all access, or uninstall the extension.

Contact: https://github.com/elitekid/lair-browser-bridge/issues

## 한국어

확장이 데이터를 다루는 방식:

- 확장은 브라우저의 Native Messaging(호스트 `com.lair.browser_bridge`)으로 같은 컴퓨터의 Lair 데스크톱 앱에만 연결합니다. 확장이 스스로 인터넷 요청을 하지 않으며, 개발자나 다른 서버로 아무것도 보내지 않습니다. (팝업의 탭 아이콘은 브라우저가 알려 준 주소에서 불러오는, 탭 줄에 보이는 것과 같은 아이콘입니다.)
- Lair 앱이 요청하면 Lair가 쓰는 탭의 제목·주소·아이콘·페이지 글·스크린샷·실시간 화면을 읽고, Lair가 보낸 클릭과 입력을 실행하며, Lair가 요청하면 페이지 대화상자(alert·confirm·prompt)에 답하고 페이지 콘솔 메시지와 페이지가 내려받는 파일 이름을 알립니다. 이 데이터는 Lair 앱으로만 갑니다.
- 사용자가 "Lair로 보내기"(오른쪽 클릭 메뉴·단축키·팝업 버튼)를 고르면 고른 것을 Lair 앱으로 보냅니다. 고른 글과 그 페이지의 제목·주소, 이미지 파일(브라우저에 남아 있지 않으면 페이지가 불러오는 것과 같은 방식으로 페이지 안에서 다시 받음), 링크, 보이는 화면 캡처, 또는 페이지 제목·주소입니다. 비밀번호 칸의 값과 쿠키는 보내지 않으며, 보낸 내용은 확장에 남기지 않습니다.
- `chrome.storage.session`에 실행 중 상태(연결 상태, Lair가 열었거나 붙은 탭 ID, Lair 창 ID, 그 탭이 속한 Lair 대화 ID, 마지막 'Lair로 보내기'가 실패한 까닭)를 두며, 브라우저를 닫으면 지워집니다. `chrome.storage.local`에는 무작위 설치 ID와, 확장이 업데이트되거나 다시 불러와져도 Lair가 탭을 이어 쓰도록 이번 브라우저 실행의 무작위 ID와 같은 탭·창 ID를 브라우저 내부 탭 ID와 함께 적은 사본만 둡니다. 이 사본은 브라우저를 다시 켜면 쓰지 않고 새로 바뀝니다. 페이지 내용·방문 기록·개인 정보는 저장하지 않고, 동기화하지 않습니다.
- 분석·광고·추적 도구와 콘텐츠 스크립트가 없습니다. 데이터를 팔거나 제3자와 나누지 않습니다.

데이터가 Lair 앱에 닿은 뒤의 처리는 Lair 앱의 개인정보 처리방침(https://elitekid.github.io/lair-site/privacy/)을 따릅니다. 예를 들어 Lair는 사용자가 Lair에서 고른 AI 서비스에 페이지 내용을 넘길 수 있습니다.

끄는 법: 브라우저의 "디버깅 중" 표시줄에서 "취소"를 누르면 그 탭이 끊기고, Lair를 끄면 모든 접근이 멈추며, 확장을 지우면 연결이 사라집니다.

문의: https://github.com/elitekid/lair-browser-bridge/issues
