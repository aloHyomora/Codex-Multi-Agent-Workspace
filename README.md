# Codex Multi-Agent Workspace

로컬 Git 프로젝트의 기획·구현·검증을 Codex 에이전트에 연결하는 개발 관리 도구다. 현재 실제 App Server에 연결하는 단일 세션 CLI를 제공한다.

Node.js 24와 설치된 Codex CLI가 필요하다. 다른 바이너리는 `CODEX_BIN`으로 지정할 수 있다.

```sh
node src/main.ts .
node src/main.ts . '도구를 사용하지 말고 WORKSPACE_OK라고 답하세요.'
```

첫 명령은 계정 유형만 확인한다. 두 번째 명령은 기존 ChatGPT 로그인으로 임시 읽기 전용 세션에서 실제 턴을 실행한다. 이벤트는 JSON Lines로 출력하며 실패는 종료 코드 1이다. 이 명령은 Codex 사용량을 소모할 수 있다.

- [제품 요구사항](PRD.md)
- [아키텍처](ARCHITECTURE.md)
- [로드맵](ROADMAP.md)
- [기술 검증](docs/PHASE-0.md)
- [prep-cook 분석 및 초기 작업](docs/PREP-COOK.md)
