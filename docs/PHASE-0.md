# Phase 0 실측 · 2026-12-13 KST

- 설치본 `codex-cli 0.177.0-alpha.2.1`, Node `v24.13.1`. `codex app-server generate-json-schema --out <dir>` 성공. v2 번들 SHA-256 `07815987d36dbce253fcbc4d09a1cc1e375c724be0ebd4a7eb42df714cd2d890`.
- 설치본에서 `initialize`, `initialized`, `account/read`, `thread/start`, `thread/resume`, `turn/start`, `turn/interrupt`, `thread/compact/start`, 토큰 갱신 스키마 확인. 압축 요청 자체의 응답은 실행 완료와 분리된다. 실제 압축·재개는 Phase 2에서 검증한다.
- 기본 제한 실행에서는 `codex app-server --stdio`가 `Operation not permitted (os error 1)`로 종료 코드 1. 허용된 로컬 실행에서 기존 `chatgpt` 계정과 `requiresOpenaiAuth: true` 확인.
- 프로젝트 임시 폴더에서 ephemeral/read-only 세션에 도구 없이 `WORKSPACE_OK` 요청. 답변 델타, 마지막 메시지와 `turn/completed`의 completed 상태를 확인했다. `thread/tokenUsage/updated`에서 `last.totalTokens=16453`, `modelContextWindow=475000` 관찰(약 3.46%). 종료 코드 0. 플러그인 아이콘 경로와 기존 상태 DB 검색 fallback 경고가 있었지만 턴이 완료됐다.
- 기존 ChatGPT 인증으로 동작했다. 실측은 계정의 Codex 사용량 한도에 포함될 수 있다. API 키를 설정하거나 API 키 인증으로 실행하지 않았으며 실제 금액·크레딧 증감은 조회하지 않았다.

[OpenAI Codex App Server](https://learn.chatgpt.com/docs/app-server)
