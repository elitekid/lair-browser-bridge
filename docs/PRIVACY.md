# Privacy Policy / 개인정보 처리방침

Lair Browser Bridge (browser extension). Last updated 2026-12-10 (December 10, 2026).

[English](#english) | [한국어](#한국어)

## English

What the extension does with data:

- It connects only to the Lair desktop app on the same computer, through the browser's Native Messaging (host `com.lair.browser_bridge`). It makes no network requests of its own and sends nothing to the developer or any other server. (The popup shows each tab's icon from the address the browser reports, the same icon the tab strip shows.)
- When the Lair app asks, it reads the tabs Lair works with: titles, URLs, favicons, page text, screenshots and the live screen. It also performs clicks and typing that Lair sends. This data goes only to the Lair app.
- It keeps only runtime state in `chrome.storage.session` (connection status, IDs of tabs Lair opened or attached to, the Lair window ID). This is cleared when the browser closes. It stores nothing on disk and syncs nothing.
- It has no analytics, no ads, no tracking and no content scripts. It does not sell or share data with third parties.

What happens after data reaches the Lair app is covered by the Lair app's own privacy policy (https://elitekid.github.io/lair-site/privacy/). For example, Lair may pass page content to an AI service the user chose in Lair.

Control: Press Cancel on the browser's "is debugging this browser" bar to detach a tab, quit Lair to stop all access, or uninstall the extension.

Contact: https://github.com/elitekid/lair-browser-bridge/issues

## 한국어

확장이 데이터를 다루는 방식:

- 확장은 브라우저의 Native Messaging(호스트 `com.lair.browser_bridge`)으로 같은 컴퓨터의 Lair 데스크톱 앱에만 연결합니다. 확장이 스스로 인터넷 요청을 하지 않으며, 개발자나 다른 서버로 아무것도 보내지 않습니다. (팝업의 탭 아이콘은 브라우저가 알려 준 주소에서 불러오는, 탭 줄에 보이는 것과 같은 아이콘입니다.)
- Lair 앱이 요청하면 Lair가 쓰는 탭의 제목·주소·아이콘·페이지 글·스크린샷·실시간 화면을 읽고, Lair가 보낸 클릭과 입력을 실행합니다. 이 데이터는 Lair 앱으로만 갑니다.
- `chrome.storage.session`에 실행 중 상태(연결 상태, Lair가 열었거나 붙은 탭 ID, Lair 창 ID)만 두며, 브라우저를 닫으면 지워집니다. 디스크에 저장하거나 동기화하지 않습니다.
- 분석·광고·추적 도구와 콘텐츠 스크립트가 없습니다. 데이터를 팔거나 제3자와 나누지 않습니다.

데이터가 Lair 앱에 닿은 뒤의 처리는 Lair 앱의 개인정보 처리방침(https://elitekid.github.io/lair-site/privacy/)을 따릅니다. 예를 들어 Lair는 사용자가 Lair에서 고른 AI 서비스에 페이지 내용을 넘길 수 있습니다.

끄는 법: 브라우저의 "디버깅 중" 표시줄에서 "취소"를 누르면 그 탭이 끊기고, Lair를 끄면 모든 접근이 멈추며, 확장을 지우면 연결이 사라집니다.

문의: https://github.com/elitekid/lair-browser-bridge/issues
