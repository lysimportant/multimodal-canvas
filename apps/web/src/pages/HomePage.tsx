import { Button } from '@multimodal-canvas/ui';
import { Collapse, Tooltip } from 'antd';
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Clapperboard,
  Layers3,
  Sparkles,
  Workflow,
  Images,
  Play,
  Type,
} from 'lucide-react';
import { useState } from 'react';
import { AppLink, appPaths, type AppRoute } from '../routing';
import { HOME_FAQ_ITEMS } from '../seo/site-content';
import { HomeDemoMedia } from './HomeDemoMedia';
import { HomeDemoImage } from './HomeDemoImage';
import { HomeGallery, useHomeGeneratedGallery } from './HomeGallery';
import { useHomeMotion } from './HomeMotion';
import { HomeHeroCopy, type HomeHeroCopyProps } from './HomeHeroCopy';
import { HomeRevealField } from './HomeRevealField';
import { homeScenes } from './home-scenes';
import { PageFrame } from './PageFrame';
import './home-page.css';
import './home-faq.css';

const homeRoute: AppRoute = { id: 'home', pathname: '/' };
export type HomePageProps = Omit<HomeHeroCopyProps, 'reveal'>;
export const homeFaqItems = HOME_FAQ_ITEMS;

const features = [
  {
    icon: Workflow,
    title: '多模态画布',
    copy: '接入已授权的 API，用连线组织文字、图片、音频和视频参考。',
  },
  {
    icon: Images,
    title: '图像与视频生成',
    copy: '在节点里选模型、调参数，从一张参考图开始设计下一个镜头。',
  },
  {
    icon: Clapperboard,
    title: '短视频复刻',
    copy: '先分析原片，再逐个绑定角色与商品，确认后生成新版本。',
  },
  {
    icon: Layers3,
    title: '提示词与版本管理',
    copy: '复用提示词 Skill，回看每次生成使用的素材、参数和结果。',
  },
];

export function HomePage({ continueProject, onNavigate }: HomePageProps) {
  const [motionEnabled, setMotionEnabled] = useState(true);
  const motionRoot = useHomeMotion(motionEnabled);
  const galleryState = useHomeGeneratedGallery();
  const [index, setIndex] = useState(0);
  const scene = homeScenes[index]!;
  const changeScene = (delta: number) =>
    setIndex((current) => (current + delta + homeScenes.length) % homeScenes.length);

  return (
    <PageFrame route={homeRoute} onNavigate={onNavigate} mainClassName="mc-home-page">
      <div ref={motionRoot} className="mc-home-experience" data-home-motion="static">
        <section className="mc-home-hero mc-home-hero-immersive" aria-labelledby="mc-home-title">
          <img
            className="mc-home-vista"
            src={scene.src}
            style={{ objectPosition: scene.focus }}
            fetchPriority="high"
            alt=""
          />
          <HomeHeroCopy continueProject={continueProject} onNavigate={onNavigate} />
          <div className="mc-home-scene-caption">
            <div className="mc-home-scene-picker" role="group" aria-label="切换首页插画">
              <button type="button" aria-label="上一幅插画" onClick={() => changeScene(-1)}>
                <ChevronLeft size={18} />
              </button>
              <button type="button" aria-label="下一幅插画" onClick={() => changeScene(1)}>
                <ChevronRight size={18} />
              </button>
              <span aria-live="polite" aria-atomic="true">
                <b>{String(index + 1).padStart(2, '0')}</b> /{' '}
                {String(homeScenes.length).padStart(2, '0')}
                <i />
                {scene.name}
              </span>
            </div>
            <div className="mc-home-motion-control">
              <Tooltip
                title={motionEnabled ? '关闭动态效果' : '开启动态效果'}
                placement="topRight"
                trigger={['hover', 'focus']}
              >
                <Button
                  type="button"
                  className="mc-home-icon-action"
                  aria-label="首页动态效果"
                  aria-pressed={motionEnabled}
                  onClick={() => setMotionEnabled((enabled) => !enabled)}
                >
                  <Sparkles size={16} aria-hidden="true" />
                </Button>
              </Tooltip>
            </div>
          </div>
          <div className="mc-home-reveal-layer" aria-hidden="true" inert>
            <HomeRevealField scene={scene} />
            <HomeHeroCopy continueProject={continueProject} reveal />
          </div>
          <span className="mc-home-pointer" aria-hidden="true" />
        </section>
        <section
          className="mc-home-capabilities mc-page-container"
          aria-label="创作功能"
          data-home-reveal
        >
          {features.map(({ icon: Icon, title, copy }, i) => (
            <article key={title}>
              <div>
                <Icon size={25} strokeWidth={1.6} aria-hidden="true" />
                <span className="mc-home-feature-number">{String(i + 1).padStart(2, '0')}</span>
              </div>
              <h2>{title}</h2>
              <p>{copy}</p>
            </article>
          ))}
        </section>
        <section
          className="mc-home-workflow-preview mc-page-container"
          id="home-demo-media"
          aria-label="多模态生成工作流预览"
          data-home-reveal
        >
          <div className="mc-home-demo-copy">
            <p className="mc-home-eyebrow">WORKFLOW DEMO</p>
            <h2>自然观察</h2>
            <p>从一段描述和一张参考图，构思一支微距短片。</p>
            <div className="node-prompt">
              <Type size={17} aria-hidden="true" />
              自然观察，微距视角。记录花瓣间细微的光影变化。
            </div>
            <div className="node-image">
              <HomeDemoImage alt="自然观察演示素材：阳光下的花朵近景" />
              <span>
                参考画面<small>960 × 540</small>
              </span>
            </div>
            <a className="node-video" href="#home-demo-video" aria-label="查看自然观察演示视频">
              <Play size={15} aria-hidden="true" />
              查看样片 <ArrowRight size={15} aria-hidden="true" />
            </a>
          </div>
          <div className="mc-home-player" id="home-demo-video">
            <HomeDemoMedia />
            <p>公开素材 · 独立演示，播放不会创建生成任务。</p>
          </div>
        </section>
        <section
          className="mc-home-gallery-section mc-page-container"
          aria-labelledby="home-gallery-title"
          data-home-reveal
        >
          <p className="mc-home-eyebrow">GALLERY</p>
          <h2 id="home-gallery-title">
            {galleryState.status === 'anonymous' ? '灵感画廊' : '我的作品'}
          </h2>
          <HomeGallery state={galleryState} />
        </section>
        <section
          className="mc-home-faq mc-page-container"
          aria-labelledby="home-faq-title"
          data-home-reveal
        >
          <div className="mc-home-faq-heading">
            <p className="mc-home-eyebrow">FAQ</p>
            <h2 id="home-faq-title">常见问题</h2>
          </div>
          <Collapse
            className="mc-home-faq-list"
            ghost
            expandIconPlacement="end"
            items={homeFaqItems.map((item) => ({
              key: item.question,
              label: item.question,
              children: <p>{item.answer}</p>,
            }))}
          />
        </section>
        <section className="mc-home-final-cta" data-home-reveal>
          <div className="mc-page-container">
            <h2>下一帧，由你创作。</h2>
            <AppLink
              className="mc-home-primary-action"
              to={appPaths.workspace}
              onClick={(event) => onNavigate?.(appPaths.workspace, event)}
            >
              查看所有项目 <ArrowRight size={17} aria-hidden="true" />
            </AppLink>
          </div>
        </section>
      </div>
    </PageFrame>
  );
}
