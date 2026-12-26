# 식단 신호등 (meal-signal)

고혈압 · 다이어트 식단 관리 웹앱. 식단의 나트륨·칼로리를 신호등(양호/주의/위험)으로 판정하고, 혈압·체중 추이를 기록합니다.

이어서 개발하는 사람과 AI 도구는 [AGENTS.md](AGENTS.md)를 먼저 읽어 주세요.

- 단일 파일 웹앱: `index.html` (Tailwind CDN, Chart.js CDN)
- 기록은 휴대폰의 브라우저 저장소에 저장됩니다. 사진 분석, 가족 혈압 보기, 자동 백업을 쓸 때만 필요한 정보가 서버로 갑니다.
- 음식 영양 데이터: `foods.js` (한식 위주 1인분 근사치, 식약처 식품영양성분 DB 대표값 참고)

## AI 사진 분석 (선택)

식단 사진 → 음식 자동 입력, 혈압계 화면 사진 → 혈압 숫자 자동 입력.
API 키를 공개 페이지에 두지 않도록 `worker/`의 작은 서버(Cloudflare Worker)를 거쳐 Gemini API(기본 모델 `gemini-3.8-flash`)를 부릅니다.

1. `cd worker && npm install`
2. `npx wrangler login` (Cloudflare 무료 계정)
3. `npx wrangler secret put GEMINI_API_KEY` (Google AI Studio에서 만든 키를 붙여넣기)
4. `npx wrangler deploy` → 나오는 주소(`https://meal-signal-ai.<이름>.workers.dev`)를
   `index.html`의 `AI_SERVER_URL`에 넣습니다.

서버 주소가 비어 있으면 앱은 지금처럼 음식 검색으로만 동작하고, 사진 버튼(혈압계 화면 찍기)은 숨겨집니다.

## 가족 혈압 보기 (시험판)

부모님 폰의 혈압을 자녀 폰에서 보는 기능입니다. 주소 끝에 `?family=1`을 붙인 초대 링크를 연 폰에서만 보입니다. 연결된 자녀 폰에는 하단에 "가족" 메뉴가 생깁니다. 서버는 `worker/src/family.ts`이고 `npx wrangler deploy`로 사진 분석 서버와 함께 올라갑니다.

## 자동 백업 (시험판)

설정의 "자동 백업"을 켜면 기록과 사진이 서버에 보관되고, 12자리 복구 번호로 다른 폰에서 되살립니다. 가족 혈압 보기와 같은 초대 링크를 연 폰에서만 보입니다. 서버는 `worker/src/backup.ts`입니다. 번호 하나에 폰 하나만 저장할 수 있어서, 새 폰에서 되살리면 이전 폰의 백업은 멈춥니다.

## PC에서 시험하기

1. `cd worker && npm install`
2. `npm run local`
3. 크롬에서 <http://localhost:8787/test.html> 을 엽니다. 폰 세 대가 나란히 나오고 기록은 따로 저장됩니다.

- 앱 파일을 고쳤으면 `npm run local`을 다시 켜야 반영됩니다.
- 시험 기록은 이 PC에만 저장됩니다. 연결을 처음부터 다시 하려면 `worker/.wrangler/state` 폴더와 브라우저의 사이트 데이터를 지웁니다.
- 모두에게 열기 전에: Play 데이터 보안 답변을 먼저 고칩니다. 저장하는 내용이 바뀌면 `privacy.html`도 같이 고칩니다.

## 구글 플레이 앱

구글 플레이 앱은 같은 페이지를 엽니다. 개인 개발자 계정으로는 의료 기능이 있는 앱을 올릴 수 없어서, 플레이 앱으로 열면 혈압, 혈압약, 가족 혈압 보기, 자동 백업을 뺍니다(`index.html`의 `STORE_APP`). 앱이 연 페이지인지는 `document.referrer`로 알아내고, 주소에 `?store=1`을 붙여도 같은 화면이 나옵니다. 이미 적어 둔 혈압과 혈압약 기록은 지우지 않습니다.
