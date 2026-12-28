import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { clearAuthSession, persistAuthSession } from '../auth-client';
import { CanvasBackgroundImage, CanvasBackgroundImageControl } from './CanvasBackgroundImage';
import {
  prepareBackgroundImage,
  readBackgroundImage,
  writeBackgroundImage,
} from './CanvasBackgroundImageStorage';

vi.mock('./CanvasBackgroundImageStorage', () => ({
  prepareBackgroundImage: vi.fn(),
  readBackgroundImage: vi.fn(),
  writeBackgroundImage: vi.fn(),
}));

const imageFile = new File(['synthetic'], 'background.png', { type: 'image/png' });
const image = new Blob(['synthetic-encoded'], { type: 'image/webp' });
const mockDisk = new Map<string, Blob>();

function signIn(id: string) {
  persistAuthSession({ user: { id, role: 'user', createdAt: '2026-12-01T00:00:00Z' } });
}

beforeEach(() => {
  vi.resetAllMocks();
  mockDisk.clear();
  signIn('background-user-a');
  vi.mocked(prepareBackgroundImage).mockResolvedValue(image);
  vi.mocked(readBackgroundImage).mockImplementation(async (id) => mockDisk.get(id) ?? null);
  vi.mocked(writeBackgroundImage).mockImplementation(async (id, blob) => {
    if (blob) mockDisk.set(id, blob);
    else mockDisk.delete(id);
  });
});

afterEach(() => {
  cleanup();
  clearAuthSession();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('本机画布图片背景', () => {
  it('外观浮层关闭后仍可接收选中的文件，并在保存完成后切换', async () => {
    const change = vi.fn();
    const view = render(
      <CanvasBackgroundImageControl canvasBackground="dots" onBackgroundChange={change} />,
    );
    const input = screen.getByLabelText('选择背景图片');
    fireEvent.click(screen.getByRole('button', { name: '选择图片' }));
    view.unmount();
    expect(input.parentElement).toBe(document.body);

    fireEvent.change(input, { target: { files: [imageFile] } });
    await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith('image'));
    expect(writeBackgroundImage).toHaveBeenCalledExactlyOnceWith('background-user-a', image);
    expect(input).not.toBeInTheDocument();
  });

  it('账户变更后丢弃仍打开的旧文件选择器结果', async () => {
    const change = vi.fn();
    render(<CanvasBackgroundImageControl canvasBackground="dots" onBackgroundChange={change} />);
    const input = screen.getByLabelText('选择背景图片');
    fireEvent.click(screen.getByRole('button', { name: '选择图片' }));
    act(() => signIn('background-user-b'));
    await act(async () => fireEvent.change(input, { target: { files: [imageFile] } }));

    expect(prepareBackgroundImage).not.toHaveBeenCalled();
    expect(writeBackgroundImage).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
  });

  it('保留保存失败的原有图片，随后仍可移除并恢复点状背景', async () => {
    mockDisk.set('background-user-a', image);
    vi.mocked(writeBackgroundImage).mockRejectedValueOnce(new Error('synthetic quota error'));
    const change = vi.fn();
    render(<CanvasBackgroundImageControl canvasBackground="image" onBackgroundChange={change} />);
    await screen.findByRole('button', { name: '更换图片' });
    fireEvent.change(screen.getByLabelText('选择背景图片'), { target: { files: [imageFile] } });
    expect(await screen.findByRole('alert')).toHaveTextContent('本机背景图片保存失败');
    expect(change).not.toHaveBeenCalled();
    expect(mockDisk.get('background-user-a')).toBe(image);

    fireEvent.click(screen.getByRole('button', { name: '移除图片' }));
    await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith('dots'));
    expect(mockDisk.has('background-user-a')).toBe(false);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('登录时读取自己的图片，切换账号即释放对象 URL', async () => {
    mockDisk.set('background-user-a', image);
    const createUrl = vi.fn(() => 'blob:synthetic-background');
    const revokeUrl = vi.fn();
    vi.stubGlobal(
      'URL',
      class extends URL {
        static createObjectURL = createUrl;
        static revokeObjectURL = revokeUrl;
      },
    );
    render(<CanvasBackgroundImage />);
    const layer = await screen.findByTestId('canvas-background-image');
    expect(layer).toHaveAttribute('src', 'blob:synthetic-background');
    expect(createUrl).toHaveBeenCalledExactlyOnceWith(image);

    await act(async () => signIn('background-user-b'));
    expect(screen.queryByTestId('canvas-background-image')).not.toBeInTheDocument();
    expect(revokeUrl).toHaveBeenCalledExactlyOnceWith('blob:synthetic-background');
    expect(readBackgroundImage).toHaveBeenCalledWith('background-user-b');
  });
});
