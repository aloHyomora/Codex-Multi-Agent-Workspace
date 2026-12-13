# Codex Multi-Agent Workspace

로컬 Git 프로젝트의 기획·구현·검증을 Codex 에이전트에 연결하는 개발 관리 도구다. 현재 실제 App Server와 연결되는 읽기 전용 CLI에서 컨텍스트 압축과 스레드 전환을 지원한다.

Node.js 24와 설치된 Codex CLI가 필요하다. 다른 바이너리는 `CODEX_BIN`으로 지정할 수 있다.

```sh
node src/main.ts .
node src/main.ts . '도구를 사용하지 말고 WORKSPACE_OK라고 답하세요.'
```

첫 명령은 계정 유형만 확인한다. 두 번째 명령은 기존 ChatGPT 로그인으로 임시 읽기 전용 세션에서 실제 턴을 실행한다. 이벤트는 JSON Lines로 출력하며 실패는 종료 코드 1이다. 이 명령은 Codex 사용량을 소모할 수 있다.

## 컨텍스트 관리 실행

```sh
mkdir -p .workspace-state
CONTEXT_THRESHOLD=40 CONTEXT_MAX_COMPACTIONS=5 node src/main.ts \
  --context .workspace-state . '작업 목표' '후속 지시'
npm test
```

환경 변수를 생략하면 40%와 5회를 사용한다. 압축 횟수 0은 임계값에 도달하면 바로 전환한다. 임계값 도달은 작업 턴이 끝난 뒤 처리한다. 관리 모드의 App Server 세션은 프로세스 종료 후 이력 조회가 가능하도록 보존한다.

## 재시작 후 작업 복구

```sh
node src/main.ts --status .workspace-state
node src/main.ts --status .workspace-state <run-id>
node src/main.ts --resume .workspace-state <run-id>
node src/main.ts --decision .workspace-state . '읽기 전용 검증을 유지한다.'
```

실행 ID는 시작 시 `run/selected` 이벤트와 상태 목록에서 확인할 수 있다. SQLite에 작업 요구사항·지시, 기술 결정, 턴·압축 기록, 인계 상태를 저장한다. 복구는 같은 실행 ID로 시작한다. 이전 런타임 호출 결과가 불확실하면 상태를 `needs_review`로 남기고 멈춘다. 원격 기록이 확인된 후 같은 명령으로 다시 조회할 수 있다.

상태에는 지시와 에이전트 결과가 포함된다. 이 디렉터리는 로컬에 보관한다. Phase 2에서 생성한 JSON 인계 파일은 수동 참고용으로 남으며 이 CLI에서 자동으로 가져오지는 않는다. [Phase 3 복구 검증](docs/PHASE-3.md)

- [제품 요구사항](PRD.md)
- [아키텍처](ARCHITECTURE.md)
- [로드맵](ROADMAP.md)
- [기술 검증](docs/PHASE-0.md)
- [prep-cook 분석 및 초기 작업](docs/PREP-COOK.md)
