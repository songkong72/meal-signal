# 식단 신호등 (meal-signal)

고혈압 · 다이어트 식단 관리 웹앱. 식단의 나트륨·칼로리를 신호등(양호/주의/위험)으로 판정하고, 혈압·체중 추이를 기록합니다.

- 단일 파일 웹앱: `index.html` (Tailwind CDN, Chart.js CDN)
- 데이터는 브라우저 localStorage에만 저장됩니다.
- 음식 영양 데이터: `foods.js` (한식 위주 1인분 근사치, 식약처 식품영양성분 DB 대표값 참고)

## AI 사진 분석 (선택)

식단 사진 → 음식 자동 입력, 혈압계 화면 사진 → 혈압 숫자 자동 입력.
API 키를 공개 페이지에 두지 않도록 `worker/`의 작은 서버(Cloudflare Worker)를 거쳐 Gemini API(기본 모델 `gemini-3.8-flash`)를 부릅니다.

1. `cd worker && npm install`
2. `npx wrangler login` (Cloudflare 무료 계정)
3. `npx wrangler secret put GEMINI_API_KEY` (Google AI Studio에서 만든 키를 붙여넣기)
4. `npx wrangler deploy` → 나오는 주소(`https://meal-signal-ai.<이름>.workers.dev`)를
   `index.html`의 `AI_SERVER_URL`에 넣습니다.

서버 주소가 비어 있으면 앱은 지금처럼 음식 검색으로만 동작하고, 카메라 버튼(혈압 찍기)은 숨겨집니다.
