import { ArrowRight, GitBranch, Play } from 'lucide-react';
import type { MouseEvent } from 'react';
import { AppLink, appPaths } from '../routing';

/** 首屏共享文案；显影副本仅用于与原文字精确对齐，不增加可交互或读屏入口。 */
export type HomeHeroCopyProps = {
  /** 当前账户本来就可见的最近项目，只复用现有导航目标。 */
  continueProject?: { id: string; name: string } | null;
  /** 普通文案层的站内导航回调，隐藏副本不提供交互。 */
  onNavigate?: (href: string, event: MouseEvent<HTMLAnchorElement>) => void;
  /** 显影副本不创建重复的 h1 或标题 ID，外层必须设置 inert 和 aria-hidden。 */
  reveal?: boolean;
};

/** 在普通首屏和圆形隐藏层复用同一布局，避免移动圆圈时文字跳动或遮住原入口。 */
export function HomeHeroCopy({ continueProject, onNavigate, reveal = false }: HomeHeroCopyProps) {
  const continueHref = continueProject ? appPaths.project(continueProject.id) : null;
  const Heading = reveal ? 'div' : 'h1';
  return (
    <div className="mc-home-hero-copy mc-home-hero-overlay">
      <p className="mc-home-kicker">AI MULTIMODAL CANVAS</p>
      <Heading id={reveal ? undefined : 'mc-home-title'} className="mc-home-title">
        LoveTV<span aria-hidden="true">.</span>
      </Heading>
      <p className="mc-home-tagline">一张画布，从灵感到成片。</p>
      <p className="mc-home-lead">连接文字、图片与声音，用 AI 创作图像和视频。</p>
      <div className="mc-home-hero-actions">
        <AppLink
          className="mc-home-primary-action"
          to={appPaths.workspace}
          onClick={(event) => onNavigate?.(appPaths.workspace, event)}
        >
          进入工作台 <ArrowRight size={17} aria-hidden="true" />
        </AppLink>
        <a className="mc-home-text-action" href="#home-demo-media">
          <Play size={15} fill="currentColor" aria-hidden="true" /> 查看演示
        </a>
      </div>
      {continueProject && continueHref && (
        <AppLink
          className="mc-home-continue-action"
          to={continueHref}
          onClick={(event) => onNavigate?.(continueHref, event)}
        >
          <GitBranch size={15} aria-hidden="true" />
          <span>继续「{continueProject.name}」</span>
          <ArrowRight size={15} aria-hidden="true" />
        </AppLink>
      )}
    </div>
  );
}
