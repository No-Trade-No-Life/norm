import {
  AudioLinesIcon,
  FileAudioIcon,
  FilmIcon,
  ImageIcon,
  MessagesSquareIcon,
  ScaleIcon,
  ScanSearchIcon,
  SearchIcon,
  WaypointsIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

import { ErrorBoundary } from '../components/error-boundary';
import { PageHeader } from '../components/page';
import { buttonVariants } from '../components/ui/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '../components/ui/tabs';
import { useI18n } from '../i18n';

import { cn } from '../lib/utils';
import { PLAYGROUND_TABS, resolvePlaygroundTab, type PlaygroundTab } from '../lib/playground';
import { ChatPage } from './chat';
import { DecisionsPage } from './decisions';
import { EmbeddingsPage } from './embeddings';
import { FingerprintsPage } from './fingerprints';
import { ImagesPage } from './images';
import { SpeechPage } from './speech';
import { TranscriptionsPage } from './transcriptions';
import { VideosPage } from './videos';
import { WebSearchPage } from './web-search';

const TAB_ICONS: Record<PlaygroundTab, ReactNode> = {
  chat: <MessagesSquareIcon />,
  images: <ImageIcon />,
  videos: <FilmIcon />,
  decisions: <ScaleIcon />,
  embeddings: <WaypointsIcon />,
  'web-search': <SearchIcon />,
  transcriptions: <FileAudioIcon />,
  speech: <AudioLinesIcon />,
  fingerprints: <ScanSearchIcon />,
};

function renderPlaygroundPanel(tab: PlaygroundTab): ReactNode {
  switch (tab) {
    case 'chat':
      return <ChatPage />;
    case 'images':
      return <ImagesPage />;
    case 'videos':
      return <VideosPage />;
    case 'decisions':
      return <DecisionsPage />;
    case 'embeddings':
      return <EmbeddingsPage />;
    case 'web-search':
      return <WebSearchPage />;
    case 'transcriptions':
      return <TranscriptionsPage />;
    case 'speech':
      return <SpeechPage />;
    case 'fingerprints':
      return <FingerprintsPage />;
  }
}

/**
 * 在线测试导航页：把全部转发面测试工具收拢到单一侧栏入口，以 URL 查询参数 `?tab=` 驱动 Tab。
 *
 * 刷新或分享 `#/playground?tab=<tool>` 会直接恢复对应工具；每次仅挂载当前激活面板，
 * 避免后台闲置工具触发额外目录/音色查询或持有录音与轮询副作用。
 */
export function PlaygroundPage() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = resolvePlaygroundTab(searchParams.get('tab'));

  const selectTab = (next: string) => {
    const resolved = resolvePlaygroundTab(next);
    if (resolved === activeTab && searchParams.get('tab') === resolved) return;
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('tab', resolved);
    setSearchParams(nextParams);
  };

  return (
    <div className="flex min-h-full flex-col gap-4">
      <PageHeader
        title={t('nav.playground')}
        description={t('pl.desc')}
        actions={
          <Link to="/consumers" className={cn(buttonVariants({ variant: 'outline', size: 'sm' }))}>
            {t('pl.manage_key')}
          </Link>
        }
      />

      <Tabs value={activeTab} onValueChange={(value) => selectTab(String(value))} className="flex min-h-0 flex-1 flex-col gap-4">
        <TabsList aria-label={t('pl.tabs_aria')} className="h-auto w-full flex-wrap justify-start">
          {PLAYGROUND_TABS.map((tab) => (
            <TabsTrigger key={tab.id} value={tab.id}>
              {TAB_ICONS[tab.id]}
              {t(tab.labelKey)}
            </TabsTrigger>
          ))}
        </TabsList>

        <TabsContent value={activeTab} className="flex min-h-0 flex-1 flex-col">
          {/* 每个工具面板独立错误边界：单个工具异常时切到其他 Tab 即可继续使用。 */}
          <ErrorBoundary key={activeTab}>{renderPlaygroundPanel(activeTab)}</ErrorBoundary>
        </TabsContent>
      </Tabs>
    </div>
  );
}
