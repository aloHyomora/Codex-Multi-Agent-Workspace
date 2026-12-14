export const executiveReportEditorialStandards = [
  '한국어 독자가 첫 문단에서 결정을 이해할 수 있도록 짧고 자연스럽게 쓴다. 기능·수치 뒤에는 유저의 어떤 선택이 달라지는지 설명한다. 작성 이력이나 역할 인계 내역을 본문이나 캡션에 넣지 않는다.',
  '모든 소제목 아래에 그 내용과 직접 관련된 이미지를 최소 한 장씩 본문에 넣는다. 캡션에는 볼 위치, 의미, 출처를 적고 동영상은 해당 장면의 시각으로 연결한다.',
  '원본 화면을 구할 수 없으면 출처에 근거한 시각 도식을 사용하고 개념도라고 표시한다. 사진을 확인한 것처럼 쓰지 않는다. 이미지 링크만 붙이는 대신 Markdown 이미지 문법을 사용한다.',
  '보고서를 개정할 때 기존의 유효한 이미지가 빠졌는지 대조한다. 최종 제출 전 이미지 주소와 실제 뷰어 표시를 확인할 수 있는 범위에서 확인한다.',
].join('\n');

export const executiveTeardownInstructions = [
  '첫 화면에서 먼저 구현할 것, 비교 실험할 것, 실측 후 결정할 것을 짧게 정리한다.',
  '플레이어의 눈앞 목표 → 막히는 지점 → 선택 → 보상 → 다음 행동을 설명한다. 수치와 상품 목록에는 어떤 행동과 결정이 달라지는지 붙인다.',
  '유저가 반응한 장면과 순위·사회적 비교를 조사한다. 해당 기능이 없는 제품은 관련 행동으로 바꿔 분석한다. 직접 관찰, 2차 자료, 가설, 미확인을 구분한다.',
  '핵심 판단은 > **핵심 인사이트 · 결론** 형태로 쓴다. 관련 화면, 검증 가능한 이미지나 영상 타임코드, 출처를 근거에 붙인다. 자료가 없으면 확인 범위를 적는다.',
  '마지막 상위 절은 ## Reference로 두고 조사 범위, 출처와 접근 한계를 모은다.',
  executiveReportEditorialStandards,
].join('\n');

export type ReportTemplate = { kind: 'executive-teardown'; instructions: string };
export type ReportCheck = { label: string; passed: boolean; details?: string[] };

export function checkExecutiveReport(markdown: string): ReportCheck[] {
  const body = markdown.replace(/^[ \t]*(?:```|~~~)[^\n]*\n[\s\S]*?^[ \t]*(?:```|~~~)[ \t]*$/gm, '');
  const headings = [...body.matchAll(/^(#{2,6})[ \t]+(.+?)\s*$/gm)];
  const image = /!\[[^\]\n]*\]\(\s*<?(?:https:\/\/[^)\s>]+|images\/[a-z0-9][a-z0-9_-]{0,99}\.(?:webp|png|jpe?g|gif))>?(?:\s+["'][^"']+["'])?\s*\)/i;
  const missingImages = headings.flatMap((heading, index) => {
    const end = headings.slice(index + 1).find(next => next[1].length <= heading[1].length)?.index ?? body.length;
    return image.test(body.slice(heading.index + heading[0].length, end)) ? [] : [heading[2]];
  });
  return [
    { label: 'Highlighted insight', passed: /^>\s*\*\*핵심 인사이트\s*·\s*[^\n]+\*\*/m.test(body) },
    { label: 'Evidence link', passed: /(?<!!)\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/i.test(body) },
    { label: 'Image in each section', passed: headings.length > 0 && missingImages.length === 0, details: missingImages },
    { label: 'Reference as final section', passed: (body.match(/^##\s+\S.*$/gm)?.at(-1)?.trim() ?? '') === '## Reference' },
  ];
}
