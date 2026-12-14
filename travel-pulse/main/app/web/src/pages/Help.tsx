// ヘルプ・よくある質問／利用規約／プライバシーポリシー／運営会社。
// 答えは実際の動き（サーバーの決まり）と合わせる。デモで無い機能（確認メール等）は「ない」と書く
import { useMemo, useState } from 'react';
import { Icon, useHotelList } from '../components/ui';
import { Link } from '../router';

interface Faq { q: string; a: string; link?: { href: string; label: string } }
const FAQ: { cat: string; icon: 'calendar' | 'clock' | 'card' | 'bed' | 'shield'; items: Faq[] }[] = [
  {
    cat: '予約について', icon: 'calendar', items: [
      { q: '予約はいつから・いつまでできますか？', a: '今日から2027年3月31日の宿泊分まで、1回のご予約で最長14泊まで承ります。空室と料金は検索の時点のものです。予約を確定するときに、もう一度空室を確認します。' },
      { q: '予約できたかどうかは、どこで確認できますか？', a: '予約が完了すると、画面に予約番号が表示されます。「予約の確認・キャンセル」で、予約番号とご予約時のメールアドレスを入れると、いつでも確認できます。', link: { href: '/lookup', label: '予約の確認・キャンセルへ' } },
      { q: '確認メールは届きますか？', a: 'このサイトはデモのため、メールは送信しません。予約完了の画面に表示される予約番号を控えてください。' },
      { q: '同じ予約が2回入ってしまうことはありますか？', a: '予約の確認画面で「予約を確定する」を続けて押したり、通信が途切れて押し直したりしても、同じ申し込みは1件として扱います。ページを再読み込みしてから申し込み直した場合は、別の予約になることがあります。予約番号が表示されたかどうかを先にご確認ください。' },
    ],
  },
  {
    cat: 'キャンセル・変更', icon: 'clock', items: [
      { q: 'キャンセル料はかかりますか？', a: '宿泊日の前日までは、オンラインで無料でキャンセルできます。宿泊日の当日以降は、オンラインではキャンセルできません。ホテルへ直接ご連絡ください。', link: { href: '/lookup', label: 'キャンセルの手続きへ' } },
      { q: '日付や人数を変更したいです', a: '変更の機能はありません。いったんキャンセルしてから、あらためてご予約ください（前日までならキャンセル料はかかりません）。' },
    ],
  },
  {
    cat: 'お支払い', icon: 'card', items: [
      { q: '支払い方法は？', a: 'ご予約時の事前決済です。チェックイン時のお支払いは不要です。このサイトはデモのため、実際の決済は行いません。' },
      { q: 'タイムセールの料金は、どうすれば適用されますか？', a: 'タイムセールのページから、受付時間内にご予約ください。限定室数に達した時点で受付を終了します。', link: { href: '/sale', label: 'タイムセールへ' } },
    ],
  },
  {
    cat: '宿泊・設備', icon: 'bed', items: [
      { q: 'チェックイン・チェックアウトの時間は？', a: 'ホテルは15:00〜24:00にチェックイン、11:00までにチェックアウトです。旅館は15:00〜19:00にチェックイン、10:00までにチェックアウトです。各ホテルのページでもご確認いただけます。' },
      { q: '子どもも泊まれますか？', a: '人数は、お子様を含めた人数でお選びください。お部屋ごとに定員があります。お子様連れには、定員4名のファミリールームや和室がおすすめです。' },
    ],
  },
  {
    cat: 'アカウント・個人情報', icon: 'shield', items: [
      { q: '会員登録は必要ですか？', a: '会員登録なしでご予約いただけます。予約の確認には、予約番号とメールアドレスを使います。' },
      { q: '口コミを書くには？', a: 'チェックインした後に、予約番号とご予約時のメールアドレスで投稿できます（1つのご予約につき1件）。お名前・メールアドレスは公開されません。', link: { href: '/reviews/new', label: '口コミを書く' } },
      { q: '問い合わせたいことがあります', a: 'お問い合わせフォームから送信すると、受付番号が表示されます。このサイトはデモのため、確認のメールは送信されません。', link: { href: '/contact', label: 'お問い合わせへ' } },
      { q: 'お気に入りはどこに保存されますか？', a: 'お使いのブラウザに保存します。別の端末やブラウザには引き継がれません。', link: { href: '/favorites', label: 'お気に入りを見る' } },
      { q: '入力した個人情報はどう扱われますか？', a: 'ご予約とホテルでのご案内のためだけに使います。詳しくはプライバシーポリシーをご覧ください。', link: { href: '/privacy', label: 'プライバシーポリシーへ' } },
    ],
  },
];

export function Help() {
  const [word, setWord] = useState('');
  const hits = useMemo(() => {
    const w = word.trim();
    return FAQ.map((c) => ({ ...c, items: c.items.filter((f) => !w || f.q.includes(w) || f.a.includes(w)) })).filter((c) => c.items.length);
  }, [word]);
  return (
    <div className="container page page--narrow">
      <header className="help-hero card">
        <Icon name="help" size={32} />
        <div>
          <h1 className="page-title">ヘルプ・よくある質問</h1>
          <p className="muted">ご予約・キャンセル・お支払いについて、よくいただくご質問をまとめました。</p>
        </div>
        <label className="search-field help-hero__search"><Icon name="search" size={16} />
          <input type="search" value={word} onChange={(e) => setWord(e.target.value)} placeholder="キーワードで探す（例：キャンセル）" aria-label="よくある質問を検索" />
        </label>
      </header>
      <div className="help-quick">
        <Link href="/lookup" className="card help-quick__item"><Icon name="search" size={22} /><strong>予約を確認する</strong><span className="muted">予約番号とメールで</span></Link>
        <Link href="/lookup" className="card help-quick__item"><Icon name="clock" size={22} /><strong>キャンセルする</strong><span className="muted">前日まで無料</span></Link>
        <Link href="/areas" className="card help-quick__item"><Icon name="map" size={22} /><strong>ホテルを探す</strong><span className="muted">エリアから</span></Link>
      </div>
      {hits.length === 0 && <div className="empty card"><p>「{word}」に当てはまる質問は見つかりませんでした。別の言葉でお試しください。</p></div>}
      {hits.map((c) => (
        <section key={c.cat} className="faq">
          <h2 className="faq__cat"><Icon name={c.icon} size={20} />{c.cat}</h2>
          {c.items.map((f) => (
            <details key={f.q} className="faq__item" open={!!word.trim()}>
              <summary>{f.q}</summary>
              <p>{f.a}</p>
              {f.link && <Link href={f.link.href} className="panel__link">{f.link.label}<Icon name="arrow" size={14} /></Link>}
            </details>
          ))}
        </section>
      ))}
    </div>
  );
}

function Doc({ title, updated, children }: { title: string; updated: string; children: React.ReactNode }) {
  return (
    <div className="container page page--narrow">
      <article className="doc card">
        <h1 className="page-title">{title}</h1>
        <p className="muted">最終更新：{updated}</p>
        <p className="doc__demo">このページは社内テックコンテスト用のデモです。実在の会社・サービスの規約ではありません。</p>
        {children}
      </article>
    </div>
  );
}

export function Terms() {
  return (
    <Doc title="利用規約" updated="2026年11月28日">
      <h2>第1条（適用）</h2>
      <p>この規約は、MothCom Travel.com（以下「本サイト」）で提供する宿泊予約サービスの利用に適用されます。本サイトは宿泊施設と旅行者をつなぐ予約サイトで、宿泊契約はお客様と各宿泊施設との間で成立します。</p>
      <h2>第2条（予約の成立）</h2>
      <p>本サイトで予約番号が表示された時点で、宿泊予約が成立します。空室と料金は予約の確定時点のものが適用されます。</p>
      <h2>第3条（キャンセル）</h2>
      <p>宿泊日の前日までは、本サイトから無料でキャンセルできます。宿泊日の当日以降のキャンセルは、宿泊施設へ直接ご連絡ください。</p>
      <h2>第4条（タイムセール）</h2>
      <p>タイムセールは受付期間内かつ限定室数の範囲でのみ予約できます。限定室数に達した時点で受付を終了します。</p>
      <h2>第5条（禁止事項）</h2>
      <p>不正な目的での予約、他人になりすました予約、本サイトの運営を妨げる行為（短時間に大量の予約や問い合わせを行う行為を含みます）を禁止します。</p>
      <h2>第6条（免責）</h2>
      <p>通信環境や天災などやむを得ない事情により、本サイトを利用できない場合があります。</p>
    </Doc>
  );
}

export function Privacy() {
  return (
    <Doc title="プライバシーポリシー" updated="2026年11月28日">
      <h2>取得する情報</h2>
      <p>ご予約の際に、氏名・メールアドレス・電話番号・宿泊日・人数をお預かりします。</p>
      <h2>利用目的</h2>
      <p>ご予約の受付・確認・キャンセル、宿泊施設でのご案内、お問い合わせへの対応のためだけに利用します。</p>
      <h2>第三者への提供</h2>
      <p>法令に基づく場合を除き、ご本人の同意なく第三者に提供しません。</p>
      <h2>本人確認</h2>
      <p>予約の確認・キャンセルでは、予約番号とご予約時のメールアドレスの両方が一致した場合のみ、予約内容を表示します。</p>
    </Doc>
  );
}

export function Company() {
  const hotels = useHotelList();
  return (
    <Doc title="運営会社" updated="2026年11月28日">
      <dl className="confirm-list doc__company">
        <dt>名称</dt><dd>MothCom Travel 株式会社（架空）</dd>
        <dt>事業内容</dt><dd>宿泊予約サイト「MothCom Travel.com」の運営（宿泊施設の運営は行っていません）</dd>
        <dt>掲載事業者</dt><dd>ホテルチェーン・温泉旅館グループ・独立系ホテルなど複数の宿泊事業者（いずれも架空）</dd>
        <dt>掲載施設数</dt><dd>{hotels.length ? `全国${hotels.length}施設` : '—'}</dd>
      </dl>
    </Doc>
  );
}
