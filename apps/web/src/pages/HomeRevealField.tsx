import type { homeScenes } from './home-scenes';

/** 复用当前插画和裁切位置，让取景圈中显影的画面与原图重叠。 */
export function HomeRevealField({ scene }: { scene: (typeof homeScenes)[number] }) {
  return (
    <div className="mc-home-reveal-field">
      <img
        className="mc-home-vista"
        src={scene.src}
        style={{ objectPosition: scene.focus }}
        alt=""
      />
    </div>
  );
}
