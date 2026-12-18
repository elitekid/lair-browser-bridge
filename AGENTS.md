# Lair Browser Bridge 작업 규약

크롬 계열 브라우저(Chrome·Edge·Brave·네이버 웨일·Vivaldi·Chromium) MV3 확장. Lair 데스크톱 앱이 Native Messaging 으로 이 확장에 붙어 실제 브라우저 탭을 읽고·찍고·조작하고, 사람은 Lair 안에서 그 탭 화면을 보고 직접 조작한다. 모든 코딩 에이전트(Claude·Codex·그 밖)가 이 파일을 따른다.

## 정본과 범위

- 메시지 형식·연결·권한·화면 스트림의 정본은 `docs/PROTOCOL.md` 하나다. 코드와 문서가 다르면 문서가 맞다. 다르게 만들 사정이 생기면 코드보다 문서를 먼저 고치고, 뜻이 바뀌면 `protocol` 판을 올린다(PROTOCOL 8절).
- 이 저장소는 확장만 만든다. Lair 앱 쪽(호스트 등록·로컬 소켓·AI 도구·앱 안 보기)은 Lair 저장소 몫이라 여기서 고치지 않는다. 시험용 가짜 호스트는 `test/` 안에서만 만든다.
- 사용자 승인·짝짓기·위험 동작 확인 단계는 만들지 않는다. 확장 설치만으로 붙는다. 남이 못 붙게 하는 것은 구조로 막는다(Native Messaging `allowed_origins`, `externally_connectable` 없음).
- 공개판 기준으로 판단한다: macOS·Windows·Linux × Chrome·Edge·Brave·웨일·Vivaldi·Chromium. 한 사람의 맥 사정에 맞추지 않는다.

## 구조 규칙

1. 자리: 서비스 워커 진입·배분은 `src/bridge.ts`, 메시지 타입은 `src/protocol.ts` 한 곳, 명령 처리는 `src/handlers/`, 페이지에 넣는 스크립트는 `src/injected/`, 팝업은 `src/popup/`, 계산은 `src/compute/`.
2. `src/compute/` 는 순수 함수만 둔다: 입력·출력은 JSON 으로 나타낼 수 있는 값, `chrome.*`·DOM·시간·난수·전역 상태를 쓰지 않는다(시간이 필요하면 인자로 받는다). 나중에 Pruv wasm 으로 같은 입출력 그대로 갈아 끼울 자리다. 함수 모양(이름·인자·결과)을 바꾸면 그 README 표도 같이 고친다. Pruv 로 옮길 때는 이 폴더를 통째로 바꾸고, 함수 한두 개씩 wasm 으로 바꾸지 않는다(JS↔wasm 주고받는 비용이 더 큼). 그때까지는 이 모양만 지킨다.
3. 정의는 한 번만: 메서드 이름·오류 코드·한도 상수(프레임 크기·ack 창·재연결 간격)는 `src/protocol.ts` 에만 두고 다른 파일에 숫자·문자열로 복사하지 않는다.
4. 리스너·타이머·디버거 연결은 해제와 함께: `chrome.*.onX.addListener`, `setInterval`, `chrome.debugger.attach`, screencast 시작에는 같은 변경에 해제 경로를 둔다. 탭이 닫히거나 연결이 끊기면 그 탭의 상태를 모두 치운다.
5. 성능은 결함과 같은 등급이다: 프레임 경로(초당 여러 번 도는 곳)에서 큰 문자열 복사·base64 재인코딩·JSON 다시 만들기를 하지 않는다. 서비스 워커 이벤트 처리기는 가볍게 두고, 응답 없는 프레임이 쌓이지 않게 PROTOCOL 2.6 의 ack 창을 지킨다.
6. 새 런타임 의존은 넣지 않는 것이 기본이다. 꼭 필요하면 이유를 커밋 메시지와 묶음 기록에 적는다. 개발 의존(빌드·형 검사·시험)은 필요한 만큼.
7. 원격 코드 금지(MV3 규칙과 웹스토어 심사): 확장이 내려받은 코드를 실행하지 않는다. 페이지 안 실행은 CDP `Runtime.evaluate` 로만 한다.

## 보안

- 확장 서명용 개인키(`*.pem`)는 저장소에 절대 넣지 않는다. 공개키만 `manifest.json` 의 `key` 에 둔다. 개인키 위치를 문서·커밋에 적지 않는다.
- 권한(`permissions`)을 늘리려면 PROTOCOL 3절을 먼저 고친다. `host_permissions`·`content_scripts`·`externally_connectable` 은 넣지 않는다.
- 로그·오류 메시지에 페이지 내용·쿠키·입력한 글을 통째로 남기지 않는다(앞 몇 글자만).

## 화면 문구

- 팝업 등 확장 화면 문구는 `static/_locales/en`·`ko` 두 벌을 같은 변경에 넣는다. 이모지는 어디에도 쓰지 않는다(문구·문서·주석·커밋).
- 공개 문구(팝업·스토어 글·스토어 그림·처리방침)의 한국어는 합쇼체로 쓰고 행동 권유만 '~하세요', 버튼·이름표는 명사형, 영문 이름 뒤 조사는 붙여 쓴다('Lair가'). 사용자에게 하는 반말 답과는 별개이니 반말·해요체가 새지 않게 한다.

## 확인

- 묶음마다: `npm run typecheck`, `npm test`(`src/compute` 단위 시험), 바뀐 명령의 가짜 호스트 왕복 시험(`npm run test:e2e`), `npm run build`.
- 단위 시험은 `src/compute` 의 순수 함수에 둔다. 크롬·CDP·Native 연결을 가짜로 바꿔 놓고 "실제로 붙었다"고 말하지 않는다. 실제 연결은 실제 브라우저에서 확인하고, 못 했으면 "확인 못 함"으로 적는다.
- 실제 브라우저 확인은 시험 전용 프로필(`--user-data-dir` 시험 폴더)로 띄운 Chrome for Testing 또는 Chromium 으로 한다(정식 크롬 137부터 `--load-extension` 이 막힘). 사용자가 평소 쓰는 브라우저 프로필은 건드리지 않는다. 맥에서는 `--use-mock-keychain --password-store=basic` 를 붙인다.
- 숨은 탭·가려진 창·최소화 창처럼 브라우저 동작에 기대는 것은 기억으로 단정하지 않고 실제로 재서 묶음 기록에 남긴다.
- OS 로 갈리는 것(호스트 매니페스트 위치·레지스트리·경로·줄바꿈·실행 권한)이 생기면 Windows·Linux 확인을 같은 묶음에 넣거나 남은 일로 적는다.

## 기록

- 진행 상태·묶음 기록·버그 목록·출시 절차(`docs/STATUS.md`·`docs/notes/`·`docs/BUGS.md`·`docs/RELEASE-CHECKLIST.md`)는 내부 문서라 공개 저장소에 없다. 주석·문서가 이 파일들을 가리켜도 여기에는 없다.
- 규칙을 늘리는 기준: 같은 실패가 실제로 되풀이됐거나 다음 묶음에서 결함이 확인됐을 때만 이 파일에 줄을 더한다. 검사 스크립트가 맡게 된 줄은 지운다.

## 커밋

- 커밋에는 DCO 서명(`git commit -s`)을 단다. 자세한 건 CONTRIBUTING.md.
- 이동만 한 커밋과 내용을 바꾼 커밋을 나눈다.
