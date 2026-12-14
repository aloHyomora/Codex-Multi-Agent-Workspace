export const executiveTeardownInstructions = [
  '첫 화면에서 먼저 구현할 것, 비교 실험할 것, 실측 후 결정할 것을 짧게 정리한다.',
  '플레이어의 눈앞 목표 → 막히는 지점 → 선택 → 보상 → 다음 행동을 설명한다. 수치와 상품 목록에는 어떤 행동과 결정이 달라지는지 붙인다.',
  '유저가 반응한 장면과 순위·사회적 비교를 조사한다. 해당 기능이 없는 제품은 관련 행동으로 바꿔 분석한다. 직접 관찰, 2차 자료, 가설, 미확인을 구분한다.',
  '핵심 판단은 > **핵심 인사이트 · 결론** 형태로 쓴다. 관련 화면, 검증 가능한 이미지나 영상 타임코드, 출처를 근거에 붙인다. 자료가 없으면 확인 범위를 적는다.',
  '마지막 상위 절은 ## Reference로 두고 조사 범위, 출처와 접근 한계를 모은다.',
].join('\n');

export type ReportTemplate = { kind: 'executive-teardown'; instructions: string };
export type ReportCheck = { label: string; passed: boolean };

export function checkExecutiveReport(markdown: string): ReportCheck[] {
  const body = markdown.replace(/^[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?^[ \t]*(?:```|~~~)[ \t]*$/gm, '');
  return [
    { label: 'Highlighted insight', passed: /^>\s*\*\*핵심 인사이트\s*·\s*[^\n]+\*\*/m.test(body) },
    { label: 'Evidence link', passed: /\]\(https?:\/\/[^\s)]+\)/i.test(body) },
    { label: 'Reference as final section', passed: (body.match(/^##\s+\S.*$/gm)?.at(-1)?.trim() ?? '') === '## Reference' },
  ];
}
