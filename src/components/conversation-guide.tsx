import { Lightbulb, MessagesSquare, Scale, Sprout } from "lucide-react";
import type { Room } from "@/lib/domain";

const guides = {
  discussion: {
    icon: MessagesSquare,
    title: "토의는 함께 방법을 찾는 시간이에요",
    meaning: "토의에서는 친구들과 생각을 모아 문제를 해결해요.",
    tip: "친구가 제안한 방법에 내 아이디어를 더해 봐요.",
    example: "학급 문고를 어떻게 정리할까요?",
    lines: ["“네 말대로 책을 종류별로 나누고, 같은 종류에는 같은 색 스티커를 붙이면 어떨까?”"],
  },
  debate: {
    icon: Scale,
    title: "토론은 서로의 근거를 살펴보는 시간이에요",
    meaning: "토론에서는 같은 주제에 대해 찬성과 반대 의견을 나눠요.",
    tip: "내 생각을 뒷받침할 이유를 찾고, 다른 의견도 끝까지 들어요.",
    example: "교실에서 식물을 키워야 할까요?",
    lines: [
      "“나는 찬성해. 매일 싹이 자라는 모습을 볼 수 있잖아.”",
      "“나는 반대해. 방학 동안 물을 주기 어렵거든.”",
    ],
  },
  daily: {
    icon: Sprout,
    title: "일상 이야기는 마음을 나누는 시간이에요",
    meaning: "오늘 겪은 일과 그때의 기분을 편하게 이야기해요.",
    tip: "친구의 이야기를 듣고 궁금한 점을 물어봐요.",
    example: "오늘 가장 즐거웠던 순간은 언제였나요?",
    lines: ["“쉬는 시간에 친구가 같이 놀자고 해서 정말 기뻤어.”"],
  },
  // Earlier servers omit the room kind until the student is approved.
  common: {
    icon: MessagesSquare,
    title: "토의와 토론은 어떻게 다를까요?",
    meaning: "토의는 함께 해결 방법을 찾고, 토론은 찬성과 반대의 근거를 살펴봐요.",
    tip: "내 생각과 그 이유를 하나씩 떠올려 봐요. 친구의 말은 끝까지 들어요.",
    example: "내 생각에 이유를 덧붙여 봐요",
    lines: ["“우리 반에 식물이 있으면 좋겠어. 매일 자라는 모습을 볼 수 있잖아.”"],
  },
};

export function ConversationGuide({ kind, compact = false }: { kind?: Room["kind"]; compact?: boolean }) {
  const guide = (kind && guides[kind]) || guides.common;
  const Icon = guide.icon;
  if (compact) return (
    <aside className="listening-tip">
      <Lightbulb size={18} aria-hidden="true" />
      <span>{guide.tip}</span>
    </aside>
  );
  return (
    <section className="conversation-guide">
      <h2><Icon size={23} aria-hidden="true" />{guide.title}</h2>
      <p>{guide.meaning}</p>
      <p>{guide.tip}</p>
      <div className="guide-example">
        <b>대화 예시</b>
        <strong>{guide.example}</strong>
        {guide.lines.map((line) => <span key={line}>{line}</span>)}
      </div>
    </section>
  );
}
