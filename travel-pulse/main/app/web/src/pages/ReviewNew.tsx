// 口コミを書く：予約番号＋メールで本人確認 → 点数（総合・項目別）・旅行の種類・本文。
// 書けるのはチェックイン済みの予約だけ・1予約1件（サーバーが判定。ここでは理由をそのまま見せる）
import { useState } from 'react';
import { api } from '../api';
import { Icon } from '../components/ui';
import { Link, useLocation } from '../router';

export const TRAVELER_LABEL: Record<string, string> = { solo: '一人旅', couple: 'カップル', family: '家族', friends: '友人', business: '出張' };
export const CATEGORY_KEYS = [
  ['cleanliness', '清潔さ'], ['location', '立地'], ['staff', 'スタッフ'], ['facilities', '設備'], ['comfort', '快適さ'], ['value', 'コスパ'],
] as const;

export function ReviewNew() {
  const { query } = useLocation();
  const [code, setCode] = useState(query.get('code') ?? '');
  const [email, setEmail] = useState('');
  const [score, setScore] = useState(8);
  const [cats, setCats] = useState<Record<string, number>>(Object.fromEntries(CATEGORY_KEYS.map(([k]) => [k, 8])));
  const [type, setType] = useState('couple');
  const [title, setTitle] = useState('');
  const [good, setGood] = useState('');
  const [bad, setBad] = useState('');
  const [nickname, setNickname] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState<{ hotelCode: string } | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const r = await api<{ review: { hotelCode: string } }>('/api/reviews', {
        method: 'POST',
        json: { code: code.trim(), email: email.trim(), score, scores: cats, travelerType: type, title, good, bad, nickname },
      });
      setDone(r.review);
      scrollTo(0, 0);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <div className="container page page--narrow">
        <section className="card done">
          <Icon name="check" size={36} />
          <h1 className="page-title">口コミを投稿しました</h1>
          <p className="muted">ご協力ありがとうございました。投稿した口コミは、ホテルのページにすぐ表示されます。</p>
          <Link className="btn" href={`/hotels/${done.hotelCode}#reviews`}>ホテルのページで口コミを見る</Link>
        </section>
      </div>
    );
  }

  const scoreSelect = (value: number, set: (n: number) => void, label: string) => (
    <label className="score-field">{label}
      <select value={value} onChange={(e) => set(Number(e.target.value))}>
        {[10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map((n) => <option key={n} value={n}>{n}</option>)}
      </select>
    </label>
  );

  return (
    <div className="container page page--narrow">
      <header className="page-head">
        <h1 className="page-title"><Icon name="pen" size={26} /> 口コミを書く</h1>
        <p className="muted">ご宿泊（チェックイン）後に、1つのご予約につき1件投稿できます。本人確認のため、予約番号とご予約時のメールアドレスを入れてください。</p>
      </header>
      <form className="card stack review-form" onSubmit={submit}>
        <fieldset className="form-grid">
          <legend>ご予約の確認</legend>
          <label>予約番号<input value={code} onChange={(e) => setCode(e.target.value)} placeholder="例：AB23CD45EF" maxLength={20} required autoComplete="off" /></label>
          <label>メールアドレス<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} maxLength={200} required autoComplete="email" /></label>
        </fieldset>
        <fieldset>
          <legend>評価（10点満点）</legend>
          <div className="score-grid">
            {scoreSelect(score, setScore, '総合')}
            {CATEGORY_KEYS.map(([k, label]) => <span key={k}>{scoreSelect(cats[k]!, (n) => setCats((p) => ({ ...p, [k]: n })), label)}</span>)}
          </div>
        </fieldset>
        <fieldset>
          <legend>旅行の種類</legend>
          <div className="chips" role="radiogroup">
            {Object.entries(TRAVELER_LABEL).map(([k, v]) => (
              <button key={k} type="button" role="radio" aria-checked={type === k} className={type === k ? 'is-on' : ''} onClick={() => setType(k)}>{v}</button>
            ))}
          </div>
        </fieldset>
        <label>タイトル<input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={60} required placeholder="例：眺めが最高でした" /></label>
        <label>良かった点<textarea value={good} onChange={(e) => setGood(e.target.value)} maxLength={1000} rows={5} required /><span className="muted counter">{good.length} / 1000</span></label>
        <label>気になった点（任意）<textarea value={bad} onChange={(e) => setBad(e.target.value)} maxLength={1000} rows={3} /><span className="muted counter">{bad.length} / 1000</span></label>
        <label>表示名（任意・20文字まで）<input value={nickname} onChange={(e) => setNickname(e.target.value)} maxLength={20} placeholder="例：Y.S.（入れない場合は「宿泊したお客様」）" /></label>
        <p className="muted review-form__note">お名前・メールアドレス・予約番号は公開されません。ホテルからの返信が付くことがあります。</p>
        {error && <p className="error" role="alert">{error}</p>}
        <button type="submit" disabled={busy}>{busy ? '送信中…' : '口コミを投稿する'}</button>
      </form>
    </div>
  );
}
