// 画面の部品が描画中に例外を出しても、ページ全体を真っ白にしない受け皿。
// React は描画中の例外を受け止める部品が無いと画面をすべて消す（④の調査で ErrorBoundary が1つも無かった）。
// ページの切り替え（key が変わる）で受け皿も作り直すので、別のページへ移れば元に戻る。
// 同じページのまま条件だけ変わる（検索条件・管理画面のホテル）ときは resetKey で戻す（中身は作り直さない）。
import { Component, type ReactNode } from 'react';

interface Props { children: ReactNode; home: string; homeLabel: string; resetKey?: string }

export class ErrorBoundary extends Component<Props, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidUpdate(prev: Props) {
    if (this.state.failed && prev.resetKey !== this.props.resetKey) this.setState({ failed: false });
  }

  componentDidCatch(error: unknown) {
    // 運営が気づけるようにブラウザのコンソールには残す（お客様の画面には中身を出さない）
    console.error('画面の表示に失敗しました', error);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <section className="container page empty" role="alert">
        <h1 className="page-title">表示できませんでした</h1>
        <p className="muted">一時的な問題でこのページを表示できませんでした。再読み込みしても直らない場合は、時間をおいてお試しください。</p>
        <div className="row">
          <button type="button" onClick={() => location.reload()}>再読み込み</button>
          <a className="btn btn-secondary" href={this.props.home}>{this.props.homeLabel}</a>
        </div>
      </section>
    );
  }
}
