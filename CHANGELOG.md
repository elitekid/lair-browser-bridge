# 바뀐 점 / Changelog

새 버전을 낼 때 `미출시` 칸을 그 버전 번호로 바꾸고, GitHub 릴리스 본문과 스토어 "이번 판에서 바뀐 점"에 그대로 씁니다(`docs/RELEASE-CHECKLIST.md` E).
When a version ships, rename the `Unreleased` section to that version and use it for the GitHub release body and the store's "what's new".

## 0.1.2

### 한국어

- 전체 페이지를 찍을 때 브라우저 화면이 왼쪽 위로 작아졌다가 돌아오던 문제를 고쳤습니다. 다만 찍는 순간 페이지의 맨 위(아주 긴 페이지는 중간중간)가 잠깐 스쳐 보일 수 있습니다.
- 아주 긴 페이지를 전체로 찍으면 그림이 깨지던 문제를 고쳤습니다.
- 브라우저를 확대한 상태에서 전체 페이지를 찍으면 일부만 담기던 문제를 고쳤습니다.
- 화면을 찍는 중에 페이지가 다른 곳으로 넘어가면 오래 기다리지 않고 실패를 알립니다.
- Lair가 쓰는 페이지가 새 창을 여는 사이에 다른 새 탭이 함께 생기면, 새 창이 대화에 들어오지 않고 바로 뜬 알림창(alert·confirm)도 Lair에 전달되지 않을 수 있던 문제를 고쳤습니다.

### English

- Fixed the page shrinking into the top-left corner while a full-page screenshot was taken. The top of the page (and, on very long pages, a few other parts) can still flash by for a moment while it is taken.
- Fixed broken full-page screenshots of very long pages.
- Fixed full-page screenshots showing only part of the page when the browser is zoomed in.
- If the page navigates away during a screenshot, it now fails quickly instead of waiting a long time.
- Fixed a new window opened by a page Lair is using sometimes being confused with another new tab created around the same time. The new window did not join the conversation, and a dialog (alert, confirm) it showed right away could fail to reach Lair.

## 0.1.1

### 한국어

- Lair가 쓰고 있는 페이지가 새 창을 열고 그 창이 열리자마자 알림창(alert·confirm·prompt)을 띄우면, 알림이 Lair에 전달되지 않고 원래 페이지까지 멈추던 문제를 고쳤습니다. 이제 Lair에서 바로 답할 수 있습니다.
- 빈 새 창을 열면서 곧바로 띄운 알림창은 때에 따라 브라우저 창에서만 답할 수 있습니다. 이때는 Lair가 페이지가 막혀 있다는 것을 알 수 있습니다.

### English

- Fixed dialogs (alert, confirm, prompt) that a new window shows as soon as it opens from a page Lair is using. They did not reach Lair, and the original page froze too. You can now answer them in Lair.
- A dialog shown at the same moment a blank new window is opened can sometimes be answered only in the browser window. Lair can now tell that the page is blocked.

## 0.1.0

첫 출시 / First release.

### 한국어

- Lair가 쓰고 있는 탭을 알아보기 쉽게 표시합니다. 페이지 가장자리에 얇은 파란 테두리와 작은 `Lair 사용 중` 꼬리표가 붙고, Lair가 페이지를 누르거나 입력하는 동안에는 가장자리 안쪽이 은은하게 빛나며 누른 자리에 물결이 퍼집니다. 움직임은 잠시 뒤 멈추고, 동작 줄이기를 켜 두면 움직이지 않습니다. 표시는 누름을 가로막지 않고 페이지 배치에 영향을 주지 않으며, Lair가 그 탭을 놓거나 Lair와 연결이 끊기면 사라집니다. Lair가 찍는 스크린샷에는 들어가지 않습니다.
- Lair가 연 탭은 창마다 파란 `Lair` 탭 묶음 하나에 들어갑니다. 원래 쓰던 탭은 자리와 탭 묶음을 옮기지 않습니다.
- Lair가 쓰고 있는 탭은 도구 모음 아이콘에 배지가 붙습니다.
- 팝업에 연결 끊기 단추가 생겼습니다.
- 화면 보기의 깜빡임, 값 입력 칸, 숨은 탭 입력, 확대한 페이지의 누름 위치를 고쳤습니다.
- Windows에서 브라우저와 함께 열린 첫 탭을 Lair에 보낼 수 없던 문제를 고쳤습니다.
- 페이지 확대 비율을 바꾼 뒤 화면 보기가 멈출 수 있던 문제를 고쳤습니다(Vivaldi).

### English

- Tabs that Lair is using are now easy to spot. The page gets a thin blue edge and a small `In use by Lair` tag, and while Lair clicks or types on the page the inside of the edge glows softly and a ripple spreads from the clicked spot. The motion stops shortly after, and nothing moves when reduced motion is on. The mark does not block clicks or change the page layout, and it goes away when Lair lets go of the tab or loses its connection. Screenshots that Lair takes do not include it.
- Tabs that Lair opens go into one blue `Lair` tab group per window. Your own tabs keep their place and tab group.
- The toolbar icon shows a badge on tabs that Lair is using.
- The popup has a Disconnect button.
- Fixed flicker in the live view, value fields, typing into hidden tabs, and click positions on zoomed pages.
- Fixed the first tab opened with the browser on Windows not being sendable to Lair.
- Fixed the live view sometimes freezing after the page zoom changed (Vivaldi).
