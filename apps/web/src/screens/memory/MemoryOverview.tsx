import { useState, type ReactNode } from 'react';
import { Skeleton } from '../../components/Skeleton';
import { useBaselineRead } from '../../data/baseline-read';
import { useBoard } from '../../data/board';
import { useIntroRead } from '../../data/intro-read';
import { useNow } from '../../data/needs-you';
import { useProjectHead } from '../../data/runtime-models';
import { IntroView } from './IntroView';
import { ProjectProfile } from './ProjectProfile';
import './memory-overview.css';

export function MemoryOverview({
  projectId,
  memory,
}: {
  projectId: string;
  memory: (onHold: (held: boolean) => void) => ReactNode;
}) {
  const project = useBoard((s) => s.board?.projects.find((p) => p.id === projectId) ?? null);
  const introRead = useIntroRead(projectId);
  const assessedRead = useBaselineRead(projectId);
  const headRead = useProjectHead(projectId);
  const now = useNow(60_000);
  const [held, setHeld] = useState(true);
  const [drawn, setDrawn] = useState(false);
  const ready =
    drawn || (!held && !introRead.loading && !assessedRead.loading && !headRead.loading);
  if (ready && !drawn) setDrawn(true);
  const intro = introRead.read?.intro ?? null;
  const head = headRead.read;
  return (
    <>
      {!ready && (
        <div className="mo-pg">
          <Skeleton />
        </div>
      )}
      <div className="mo-pg" hidden={!ready}>
        {ready && project && (
          <ProjectProfile
            id={project.id}
            name={project.name}
            summary={intro?.summary ?? null}
            sources={intro?.sources ?? []}
            base={project.roots[0]}
            branch={head?.branch ?? null}
            committedAt={head?.committed_at ?? null}
            now={now}
            languages={intro?.languages ?? []}
          />
        )}
        {memory(setHeld)}
        {ready && <IntroView key={projectId} projectId={projectId} />}
      </div>
    </>
  );
}
