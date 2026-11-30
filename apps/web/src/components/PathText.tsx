import { splitPath } from '../data/format';

export function PathText({ path, className }: { path: string; className?: string }) {
  const [head, tail] = splitPath(path);
  return (
    <span className={className ? `path ${className}` : 'path'} title={path}>
      <span>{head}</span>
      <span>
        <bdi dir="ltr">{tail}</bdi>
      </span>
    </span>
  );
}
