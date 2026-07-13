# aplan aquarium

WebGL 아쿠아리움을 백본으로 한 브랜드 인트로. 오리지널 데모(Google / Gregg Tavares, BSD)를 그대로 두고 위에 스타일·시점·로고 레이어를 얹었습니다.

**Live:** `aquarium/aquarium.html`

## 추가된 것

- **스타일 FX** (`postfx.js`) — 오프스크린 FBO + 풀스크린 셰이더로 툰/셀·픽셀·색보정을 런타임 토글
- **카메라** — "올려다보기" 프리셋 + pitch/yaw 트림(사방 화살표)
- **로고 평면** (`logo.js`) — 로고를 탱크 안 빌보드로 띄워 물고기가 앞뒤·사이로 헤엄침. 다중 표시, 위치/깊이/크기 조절
- **설정 JSON 복사 / URL 파라미터**로 상태 재현

## 조작

- **P** — UI(튜닝 패널 + 상단 오버레이) 표시/숨김 토글
- URL 예: `?view=6&fx=toon,edge&logo=a-media&pitch=-6`

## 라이선스

베이스 아쿠아리움 데모는 원저작권/BSD 라이선스를 따릅니다 (`LICENSE.md`, 각 파일 헤더 유지).
