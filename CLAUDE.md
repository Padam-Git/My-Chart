# 나만의 차트
- `index.html`을 바꿀 때마다 `<meta name="app-version">` 값을 올린다. 설치된 앱은 이 값이 달라야 새 버전을 적용한다.
- 공개 저장소다. 비밀번호, 인증키, 백업 내용, 개인 매매 공식은 넣지 않는다.
- `main`에 올리면 GitHub Pages(화면)와 Cloudflare Workers(`server/worker.js`, 가격 알림)가 함께 갱신된다.
- 실제 주식 시세는 `server/stock.js`가 한국투자증권 Open API로 받는다. 인증키는 Cloudflare Secret(`KIS_KEY`, `KIS_SECRET`)에만 둔다. 주문 기능은 넣지 않는다.
