# Codex Multi-Agent Workspace

로컬 Git 프로젝트의 기획·구현·검증을 Codex 에이전트에 연결하는 개발 관리 도구다. 현재 실제 App Server와 연결되는 읽기 전용 CLI에서 컨텍스트 압축과 스레드 전환을 지원한다.

Node.js 24와 설치된 Codex CLI가 필요하다. 다른 바이너리는 `CODEX_BIN`으로 지정할 수 있다.

```sh
node src/main.ts .
node src/main.ts . '도구를 사용하지 말고 WORKSPACE_OK라고 답하세요.'
```

첫 명령은 계정 유형만 확인한다. 두 번째 명령은 기존 ChatGPT 로그인으로 임시 읽기 전용 세션에서 실제 턴을 실행한다. 이벤트는 JSON Lines로 출력하며 실패는 종료 코드 1이다. 이 명령은 Codex 사용량을 소모할 수 있다.

처음 사용하는 경우 [한국어 사용 가이드](docs/USER-GUIDE.md)에서 설치, 프로젝트 등록, 개발 승인, 결과 검토를 확인한다.

## 웹 대시보드

```sh
npm ci
npm run build
WORKSPACE_PROJECT=/path/to/prep-cook npm run dashboard
```

브라우저에서 [로컬 대시보드](http://127.0.0.1:4174)를 연다. 초기 프로젝트를 생략하고 화면에서 Git 경로를 등록할 수도 있다. `WORKSPACE_STATE`로 SQLite 디렉터리, `WORKSPACE_PORT`로 포트를 지정한다.

프로젝트에서 작업 지시와 선택적 후속 지시를 등록하고 **Run task**를 누른다. 승인 옵션을 켠 작업은 승인 후에 실행할 수 있다. **Pause after turn**은 진행 중인 턴의 완료를 기다리고 이후 작업을 보류한다. **Resume**은 저장된 상태에서 진행한다. 브라우저 실행도 기존 ChatGPT 인증과 읽기 전용 세션을 사용한다.

보드는 프로젝트별 완료율과 대기·진행·종료 상태를 표시한다. 실행 화면에서 모델, 컨텍스트, 압축, 세션 전환, 모델 응답, 셸 실행 종료 상태를 확인한다. 단일 실행 화면의 에이전트 이름과 역할은 그 실행의 설정이다. [Phase 4 검증](docs/PHASE-4.md)

## 역할별 워크플로우

**Workflows**에서 프로젝트의 Planner, PM, Developer, QA 프로필을 선택해 목표를 등록한다. 프로필의 이름·역할·지침·모델을 추가하거나 수정할 수 있다. 실행은 생성 시점 설정을 보존한다.

**Start planning**은 Planner와 PM을 순서대로 실행한다. PM이 제출한 정확한 파일 경로와 의존성을 확인하고 **Approve development**를 누른 뒤 **Start development**로 진행한다. 파일을 공유하지 않는 준비된 개발 작업은 최대 두 개까지 별도 worktree에서 병렬 실행한다. 선택한 개발 후속 지시는 작업별로 같은 관리 실행에 순서대로 전달한다. 후속 지시 사이에도 컨텍스트 정책을 적용하므로 저장된 작업을 새 세션으로 이어갈 수 있다. QA 실패 시 승인된 파일 범위 안에서 설정한 횟수까지 수정하고, 별도 QA 세션이 최종 커밋을 검증한다.

결과는 상태 디렉터리 아래 통합 worktree와 `codex/workflow-…/integration` 브랜치에 남는다. 화면에서 경로·커밋·단계별 세션과 테스트 결과를 확인할 수 있다. 통합 브랜치를 대상 저장소의 메인 브랜치에 병합하거나 원격에 푸시하는 작업은 사용자가 검토 후 진행한다. [Phase 5 검증](docs/PHASE-5.md)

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
