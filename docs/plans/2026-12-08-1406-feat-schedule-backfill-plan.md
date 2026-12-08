---
title: Chronicle 스케줄 대체 실행 - Plan
type: feat
date: 2026-12-08
topic: schedule-backfill
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-brainstorm
execution: code
---

# Chronicle 스케줄 대체 실행 - Plan

## Goal Capsule

- **Objective:** 운영자가 켜 둔 GitHub Actions 워크플로는 GitHub가 schedule 실행을 버려도 예정 시각에서 몇 분 안에 반드시 한 번 돈다. GitHub가 놓친 예정분은 그 저장소 안에 증적으로 남는다.
- **Product authority:** 저장소 소유자. 첫 사용자는 소유자의 팀이고, 누구나 자기 인프라에 설치할 수 있는 오픈소스로 공개한다.
- **Open blockers:** 없음.

---

## Product Contract

### Summary

Chronicle은 자기 인프라에 띄우는 상시 서버와, 인증용으로 설치하는 GitHub App으로 이뤄진다.
서버는 운영자가 고른 워크플로의 예정분을 주기적으로 대조해, GitHub가 실행을 만들지 않은 예정분만 `workflow_dispatch`로 대신 호출한다.
놓친 예정분과 대체 실행은 워크플로별 이슈 장부에 기록한다.

### Problem Frame

GitHub Actions의 `schedule` 이벤트는 공식 문서상 실행을 보장하지 않는다. 부하가 높으면 늦어지거나 버려질 수 있다고만 적혀 있다.
2026년 8월 말부터 GitHub Community에 schedule 실행이 몇 시간씩 늦거나 아예 만들어지지 않는다는 보고가 쌓였다. 개인 Free 계정의 private 저장소 사례도 있다. GitHub 직원 답변은 없고, 해결 표시도 없다.

소유자의 팀이 직접 측정한 결과도 같다. `*/15` 워크플로가 2026-12-04~07 사흘 동안 약 300번 돌아야 했는데, schedule 실행은 10번만 만들어졌다. 실패나 취소 기록은 없었고, 실행 자체가 생기지 않았다.
cron 분을 정각 배수에서 옮기라는 공식 권고도 따라 봤다. 그 뒤 4.5시간 동안 schedule 실행은 0번이었다.
같은 저장소에서 `workflow_dispatch` 실행은 매번 몇 초 안에 시작했다.

이 팀은 지금 GitHub schedule을 현실적으로 쓸 수 없다. GitHub가 언제 고칠지도 알 수 없다.
이미 이 문제를 겨냥한 외부 SaaS가 몇 개 있다. 하지만 그 서비스들을 쓰려면 저장소의 Actions 쓰기 토큰을 외부에 넘겨야 한다. 보안 규율이 있는 팀은 그 권한을 넘길 수 없다.

### Actors

- A1. 운영자: Chronicle을 설치하고, 대상 워크플로 목록을 관리한다.
- A2. 대상 저장소 구성원: 장부 이슈를 읽거나 구독해서 놓친 예정분을 확인한다.
- A3. GitHub: schedule 실행을 만들거나 버리고, `workflow_dispatch` 호출을 받아 실행을 만든다.
- A4. Chronicle 서버: 예정분을 대조하고, 대체 호출과 장부 기록을 한다.

### Key Decisions

- **첫 버전은 화면 없이 낸다.** 증적은 GitHub 안에 남기고, 화면은 나중으로 미룬다. (session-settled: user-directed — chosen over 첫 버전부터 웹 화면 제공: 설치하는 쪽이 웹 서버·로그인·정적 파일을 챙길 필요가 없다) Governs R9, R11
- **증적은 워크플로별 이슈 장부에 남긴다.** 사람이 바로 읽고 검색할 수 있고, 대상 워크플로를 고치지 않아도 된다. (session-settled: user-directed — chosen over 기본 브랜치 커밋의 check run, 대체 실행의 입력값·run-name: check run은 놓친 실행이 많으면 커밋이 지저분해지고, 입력값 방식은 대상 워크플로마다 파일을 고쳐야 한다) Governs R9, R10
- **장부는 하루에 댓글 하나를 두고 그날 기록을 덧붙인다.** 지금 비율이면 15분 워크플로 하나에 하루 90개 넘는 댓글이 생긴다. GitHub가 댓글 수정 이력을 보여 주므로 증적은 남는다. Governs R10
- **늦게 도착한 GitHub schedule 실행은 건드리지 않는다.** GitHub의 schedule 실행에는 어느 예정분인지 정보가 없어서, 취소하면 정상 실행을 잘못 죽일 수 있다. (session-settled: user-directed — chosen over 늦게 온 실행 취소, 유예 없이 매번 호출: 지금 GitHub schedule 도착은 하루 몇 번뿐이라 중복 비용이 작다) Governs R5, R8
- **대상은 운영자의 설정 목록으로만 켠다.** 수동 실행이 다른 뜻인 워크플로(예: 수동 실행이면 배포)를 자동으로 잡으면 15분마다 배포가 나갈 수 있다. (session-settled: user-directed — chosen over 대상 저장소의 표식 파일, 조건이 맞는 워크플로 자동 전부: 운영자가 한 팀이면 한 곳에서 관리하는 쪽이 가장 단순하고 대상 저장소를 건드리지 않는다) Governs R1
- **재개 뒤에는 가장 최근 예정분 하나만 대신 호출한다.** 대부분의 schedule 작업은 최신 상태로 맞추는 일이라 한 번이면 충분하다. (session-settled: user-directed — chosen over 놓친 예정분 전부 순서대로 실행, 다음 예정분부터 재개: 전부 실행하면 재시작 직후 실행이 몰리고, 다음 예정분까지 기다리면 최대 한 주기가 빈다) Governs R6
- **상시 서버로 돌고, GitHub App은 인증에만 쓴다.** 서버가 직접 시간을 재야 외부 cron 없이 돌 수 있다. 웹훅을 받지 않으므로 공개 주소가 필요 없다. (session-settled: user-directed — chosen over 밖의 cron이 주기적으로 부르는 상태 없는 점검기, 웹훅을 받는 App 서버: 상시 서버여야 cron 역할을 스스로 한다. 웹훅 서버는 사내망에서 공개 주소를 마련하기 어렵다) Governs R3, R12
- **서버 안에서는 정확한 시각을 기다리지 않고 짧은 주기로 대조한다.** 매 주기에 GitHub 실행 목록과 장부를 보고 "실행도 기록도 없는 예정분"을 계산한다. 그러면 재시작해도 잃는 상태가 없다. 반응은 대조 주기만큼 늦어진다. Governs R3, R6
- **GitHub가 고치면 내리는 다리 도구로 설계한다.** GitHub가 고친 뒤에도 계속 띄울 이유는 소유자 팀에 없다. 그래서 설치와 걷어내기 비용을 가장 작게 둔다. Governs R14
- **스택은 TypeScript, Bun, Effect로 한다.** 화면을 미뤘으므로 Vite+와 shadcn(Base UI)은 첫 버전에 쓰지 않는다. Effect는 재시도·시간 처리·오류 타입이 핵심 동작과 겹친다. 대신 Effect에 익숙하지 않은 기여자에게는 진입 장벽이 된다.

### Requirements

**대상과 예정분**

- R1. 운영자는 설정 파일에 `저장소/워크플로 파일` 목록을 적어 대상을 켠다. 목록에 없는 워크플로는 어떤 호출도 받지 않는다.
- R2. 예정분은 대상 워크플로 파일의 `on.schedule` cron에서 읽는다. 워크플로 파일의 cron이 바뀌면 다음 대조부터 새 값을 따른다.

**대조와 대체 실행**

- R3. 서버는 상시 떠 있으면서 짧은 주기로 지난 예정분을 대조한다.
- R4. 예정분 뒤 유예 시간 안에 그 워크플로의 GitHub schedule 실행이 생기지 않으면, `workflow_dispatch`로 한 번 대신 호출한다. 한 예정분에 대체 호출은 최대 한 번이다.
- R5. 대체 호출한 뒤 GitHub schedule 실행이 늦게 도착하면, 그 실행을 취소하지 않고 그대로 둔다.
- R6. 서버가 멈춰 있던 동안 예정분이 여러 개 지나갔으면, 재개 뒤 가장 최근 예정분 하나만 대신 호출한다. 나머지 예정분은 놓친 것으로 장부에만 남긴다.
- R7. 대체 호출이 실패하면(예: 대상 워크플로에 `workflow_dispatch`가 없거나 필수 입력값이 있음) 실패로 장부에 남긴다. Chronicle은 대상 워크플로를 고치지 않는다.
- R8. README는 대상 워크플로가 두 번 실행돼도 안전해야 한다는 조건을 사용 전제로 밝힌다.

**증적**

- R9. 대상 워크플로마다 장부 이슈를 하나 둔다. 장부에는 놓친 예정분, 대체 실행 링크, 늦게 도착한 원본 실행과 그 지연, 대체 호출 실패를 기록한다.
- R10. 장부는 하루에 댓글 하나를 두고, 그날 생긴 기록을 그 댓글에 덧붙인다.
- R11. R9의 기록과 같은 내용을 구조화 로그(JSON)로 표준 출력에도 낸다.

**설치와 걷어내기**

- R12. 인증은 GitHub App으로 한다. 서버는 GitHub로 나가는 호출만 하고 웹훅을 받지 않는다.
- R13. App이 요구하는 권한은 대체 호출과 실행 조회, 워크플로 파일 읽기, 이슈 쓰기로 한정한다. 저장소 내용 쓰기 권한은 요구하지 않는다.
- R14. 서버를 끄고 App을 지우면 대상 저장소에 남는 흔적은 장부 이슈뿐이다. 대상 워크플로에는 `workflow_dispatch` 트리거가 있어야 한다는 것 외에 아무 변경도 요구하지 않는다.
- R15. 외부 서비스를 거치지 않고, 운영자가 자기 인프라에 설치해 돌릴 수 있다.

### Key Flows

- F1. 한 번의 대조
  - **Trigger:** 서버의 대조 주기가 돌아온다.
  - **Actors:** A4, A3
  - **Steps:** 대상 워크플로마다 지난 예정분을 계산한다. 각 예정분에 대해 GitHub schedule 실행이 유예 시간 안에 생겼는지, 장부에 이미 기록이 있는지 본다. 둘 다 없으면 놓친 것으로 판정한다. 놓친 예정분 중 가장 최근 것만 대신 호출하고, 결과를 장부와 로그에 남긴다. 유예 시간이 지난 뒤 생긴 GitHub schedule 실행은 늦은 원본으로 장부에 남긴다.
  - **Outcome:** 처리한 예정분은 모두 "원본 실행됨", "대체 실행됨", "놓침(기록만)", "대체 실패" 중 하나로 정리된다.
  - **Covered by:** R3, R4, R5, R6, R7, R9, R11

```mermaid
flowchart TB
  T[대조 주기] --> S[대상 워크플로의 지난 예정분 계산]
  T --> LATE[유예 시간 뒤 생긴 GitHub schedule 실행을 늦은 원본으로 기록]
  S --> Q{유예 시간 안에 GitHub schedule 실행이 있나}
  Q -->|있음| OK[원본 실행됨: 아무것도 안 함]
  Q -->|없음| L{장부에 이미 기록이 있나}
  L -->|있음| DONE[이미 처리됨]
  L -->|없음| N{놓친 예정분 중 가장 최근인가}
  N -->|아니오| REC[놓침으로 장부에만 기록]
  N -->|예| D[workflow_dispatch 호출]
  D -->|성공| OKD[대체 실행 링크를 장부에 기록]
  D -->|실패| FAIL[대체 실패를 장부에 기록]
```

### Acceptance Examples

- AE1. **Covers R4.** **Given** 10:15 예정분이 있고 **When** 10:17에 GitHub schedule 실행이 생기면 **Then** Chronicle은 호출하지 않고 장부에도 기록하지 않는다.
- AE2. **Covers R4, R9, R10.** **Given** 10:15 예정분에 유예 시간이 지나도록 GitHub schedule 실행이 없고 **When** 다음 대조가 돌면 **Then** `workflow_dispatch`로 한 번 호출하고, 그날의 장부 댓글에 "10:15 놓침, 대체 실행 링크"를 덧붙인다.
- AE3. **Covers R5, R9.** **Given** 10:15 예정분을 대체 실행으로 메웠고 **When** 18:00에 GitHub schedule 실행이 뒤늦게 생기면 **Then** 그 실행은 그대로 돌고, 장부에 "늦은 원본 도착"과 지연 시간을 남긴다.
- AE4. **Covers R6.** **Given** 15분 주기 워크플로가 있고 서버가 3시간 멈춰 있어 예정분 12개가 지나갔고 **When** 서버가 다시 켜지면 **Then** 12개를 모두 놓친 것으로 장부에 남기고, 대체 호출은 가장 최근 예정분 하나에만 한다.
- AE5. **Covers R7.** **Given** 목록에 있는 워크플로에 `workflow_dispatch` 트리거가 없고 **When** 예정분을 놓치면 **Then** 대체 호출 실패를 장부에 남기고 워크플로 파일은 고치지 않는다.
- AE6. **Covers R1.** **Given** 같은 저장소에 `schedule`과 `workflow_dispatch`가 둘 다 있지만 목록에 없는 워크플로가 있고 **When** 그 워크플로의 예정분이 버려지면 **Then** Chronicle은 아무 호출도, 기록도 하지 않는다.

### Success Criteria

- 소유자 팀이 켜 둔 워크플로를 기준으로, 일주일 동안 예정분의 99% 이상이 예정 시각에서 "유예 시간 + 대조 주기" 안에 원본이든 대체든 한 번 실행된다.
- 같은 기간에 놓친 예정분은 빠짐없이 장부에 남는다.

### Scope Boundaries

**Deferred for later**

- 웹 화면(Vite+, shadcn). 놓친 비율 같은 통계를 보여 주는 화면은 나중에 다시 검토한다.
- Slack 같은 별도 알림. 첫 버전에서는 장부 이슈를 구독해 GitHub 알림으로 받는다.
- 놓친 예정분을 전부 순서대로 실행하는 워크플로별 옵션.
- 웹훅 수신, 여러 조직을 받는 서비스형 운영.

**Outside this product's identity**

- 범용 작업 스케줄러. Chronicle은 GitHub Actions 워크플로를 깨우기만 하고, 작업 자체를 실행하지 않는다.
- 남이 운영하는 SaaS. 토큰을 외부에 넘기지 않는 것이 이 도구가 있는 이유다.
- 늦게 온 GitHub 실행을 취소하거나 대상 워크플로를 고치는 등, GitHub 쪽 실행에 개입하는 기능.

### Dependencies / Assumptions

- GitHub의 schedule 실행에는 어느 예정분인지 알려 주는 정보가 없고, cron 문자열과 생성 시각만 있다. 공식 문서로 확인하지 않았다.
- GitHub는 워크플로에 선언하지 않은 `workflow_dispatch` 입력값을 거절한다. 그래서 대체 실행에 예정분 정보를 실을 수 없다고 보고 R9를 정했다. 공식 문서로 확인하지 않았다.
- GitHub가 schedule을 고치면 대체 호출은 거의 일어나지 않는다. 그때는 도구를 내린다.
- 운영자는 서버를 상시 띄울 인프라와, GitHub API로 나가는 경로를 가지고 있다.

### Outstanding Questions

**Deferred to Planning**

- 유예 시간과 대조 주기의 기본값.
- 대체 호출이 일시적으로 실패했을 때 재시도할지, 몇 번 할지.
- 재개 시 몇 시간 전까지 거슬러 올라가 놓친 예정분을 계산할지.
- 장부 이슈를 만들고 다시 찾는 방법(제목 규칙, 라벨 등).
- cron 해석 기준. GitHub schedule은 UTC 기준이다. GitHub가 그 밖의 cron 문법이나 필드를 지원하는지 확인한다.
- 대상 워크플로가 많을 때 GitHub API 호출량 제한 안에 머무는 방법.
- 설정 파일 형식과 배포 형태(단일 실행 파일, 컨테이너 이미지).

### Sources / Research

- GitHub Docs, Events that trigger workflows: schedule — https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule
- GitHub Community Discussion #206019, Scheduled (cron) workflows stopped firing — https://github.com/orgs/community/discussions/206019
- GitHub Community Discussion #210111, Scheduled workflow runs are starting hours away from the configured cron times — https://github.com/orgs/community/discussions/210111
