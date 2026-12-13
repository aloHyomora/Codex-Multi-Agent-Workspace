# Phase 2 · Context Manager

2026-12-13 KST. 설치된 Codex `0.177.0-alpha.2.1`와 기존 ChatGPT 인증으로 실측했다. API 키 인증은 사용하지 않았다.

## 실제 실행

- 수동 계약 실측은 일반 턴 16,454 / 475,000 토큰 이후 압축 요청 `{}` 응답, 별도 압축 턴, 동일 항목의 `contextCompaction` 시작·완료, 성공 턴 종료를 확인했다. 압축 턴에서 보고된 값은 19,474 / 475,000이었다. 압축 요청 직전·직후 관측만으로 남은 창을 추정할 수 없어 임계값 판단은 일반 작업 턴에 한정했다.
- `CONTEXT_THRESHOLD=1 CONTEXT_MAX_COMPACTIONS=1` 실행에서 첫 일반 턴 16,469 / 475,000 관측 후 압축 1회 완료. 다음 턴 16,571 / 475,000에서 이전 스레드 상태를 파일로 저장하고 새 스레드를 열었다. 새 스레드의 자동 인계 턴이 `RESUMED MANGO-724`를 응답했고 이전·신규 스레드 ID와 재개 턴 ID를 확인했다. 체크포인트의 파일 모드는 `0600`, 실행 종료 코드는 0이었다.
- 첫 통합 실행은 Node의 TypeScript strip-only 모드에서 매개변수 프로퍼티를 지원하지 않아 종료 코드 1이었다. 일반 필드 선언으로 변경한 뒤 재실행은 통과했다. 기존 플러그인 아이콘 경고와 상태 DB 검색 fallback은 실제 턴을 막지 않았다.

```sh
mkdir -p .workspace-state
CONTEXT_THRESHOLD=1 CONTEXT_MAX_COMPACTIONS=1 node src/main.ts --context .workspace-state . \
  'Remember checkpoint code MANGO-724. Reply PLAN_READY and include the checkpoint code. Do not use tools.' \
  'Report the checkpoint code and leave a next step: reply RESUMED plus the checkpoint code after session handoff. Do not execute that next step yet. Do not use tools.'
node --test tests/*.test.ts
```

## 정책 및 범위

단위·프로토콜 테스트에서 기본 40% 경계, 압축 성공 5회 후 새 일반 턴에서 전환, 누락 사용량, 중복 및 동시 이벤트, 압축 실패, 관련 없는 압축 항목 제외, 재개 실패 시 인계 보존을 검증했다. 기본 40%·5회 전체 동작은 Phase 6에서 실계정으로 검증할 예정이다. 이번 실측은 임시 폴더의 읽기 전용 턴이며 prep-cook 소스와 운영 환경에 변경이 없었다. prep-cook 최신 STATUS의 확장 UX는 8/12이므로 Phase 6 후보는 실제 실행 직전 최신 계획에 맞춰 다시 선택한다.

[OpenAI Codex App Server](https://learn.chatgpt.com/docs/app-server)
