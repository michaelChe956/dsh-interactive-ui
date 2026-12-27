/**
 * 内存假控制器：与 @iui/core 的 SurfaceController 同一接口，只在内存里保存快照与状态。
 *
 * 真实控制器带私有字段，测试替身无法直接实现它，只能经 unknown 断言；断言之后外壳只应读取
 * snapshot、data、revoked、unsaved、inFlight、validationFresh、conflict、canSubmit、composing、
 * composingText、humanTouched，并调用 closeView、subscribe。其余成员按真实接口的签名占位，访问即抛错：外壳只在
 * 渲染器发出对应意图时才调到它们，越过这份清单的访问在用例里立刻暴露。
 * 图鉴经 Vite 别名引入同一份文件；这里只做类型引用，运行时不加载 @iui/core。
 */
import type { ConflictState, SurfaceController } from '@iui/core';
import type { Change, Issue, SurfaceSnapshot } from '@iui/protocol';

type Real = SurfaceController;
/** 本轮用到的成员。 */
type Used =
  | 'snapshot'
  | 'data'
  | 'revoked'
  | 'unsaved'
  | 'inFlight'
  | 'issues'
  | 'validationFresh'
  | 'conflict'
  | 'canSubmit'
  | 'composing'
  | 'composingText'
  | 'humanTouched'
  | 'closeView'
  | 'subscribe'
  | 'dispose';
/** 其余成员：签名取自真实接口，接口变化时这里的类型随之变化。 */
type Rest = Exclude<keyof Real, Used>;
/** 成员类型：方法取返回值，属性取自身。 */
type ValueOf<K extends keyof Real> = Real[K] extends (...args: never[]) => unknown ? ReturnType<Real[K]> : Real[K];

/** 假控制器的可变状态；未给出的项取「已保存、预检新鲜、无冲突」的初始值。 */
export interface FakeFlags {
  revoked: boolean;
  unsaved: boolean;
  inFlight: Change[] | null;
  issues: readonly Issue[];
  validationFresh: boolean;
  conflict: ConflictState | null;
  /** 正在输入法组合的路径与半段文字；没有组合时为 null。 */
  composing: string | null;
  composingText: string | null;
  /** 人工保护路径：宿主保存的与本人待发的修改都算。 */
  protected: readonly string[];
}

function unused(member: Rest): never {
  throw new Error(`FakeSurfaceController 未实现 ${member}`);
}

export class FakeSurfaceController {
  private current: SurfaceSnapshot;
  private flags: FakeFlags;
  private readonly listeners = new Set<() => void>();
  /** closeView() 的调用次数。 */
  closeViewCalls = 0;

  constructor(snapshot: SurfaceSnapshot, flags: Partial<FakeFlags> = {}) {
    this.current = snapshot;
    this.flags = {
      revoked: false,
      unsaved: false,
      inFlight: null,
      issues: [],
      validationFresh: true,
      conflict: null,
      composing: null,
      composingText: null,
      protected: [],
      ...flags,
    };
  }

  get snapshot(): Real['snapshot'] {
    return this.current;
  }

  get data(): Real['data'] {
    return this.current.data;
  }

  get revoked(): Real['revoked'] {
    return this.flags.revoked;
  }

  get unsaved(): Real['unsaved'] {
    return this.flags.unsaved;
  }

  get inFlight(): Real['inFlight'] {
    return this.flags.inFlight;
  }

  get issues(): Real['issues'] {
    return this.flags.issues;
  }

  get validationFresh(): Real['validationFresh'] {
    return this.flags.validationFresh;
  }

  get conflict(): Real['conflict'] {
    return this.flags.conflict;
  }

  /** 与控制器同一口径：open、未撤权、没有未保存修改与在途请求、预检新鲜且没有阻断项才可提交。 */
  get canSubmit(): Real['canSubmit'] {
    const { revoked, unsaved, inFlight, validationFresh, conflict } = this.flags;
    return (
      this.current.status === 'open' &&
      !revoked &&
      !unsaved &&
      inFlight === null &&
      validationFresh &&
      conflict === null &&
      this.flags.issues.every((issue) => issue.severity !== 'error')
    );
  }

  get composing(): Real['composing'] {
    return this.flags.composing;
  }

  get composingText(): Real['composingText'] {
    return this.flags.composingText;
  }

  get humanTouched(): Real['humanTouched'] {
    return this.flags.protected;
  }

  closeView(): void {
    this.closeViewCalls += 1;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.listeners.clear();
  }

  /** 当前订阅数。 */
  get listenerCount(): number {
    return this.listeners.size;
  }

  /** 用例入口：更新快照或状态，并像真实控制器一样通知订阅者。 */
  update(patch: Partial<FakeFlags> & { snapshot?: SurfaceSnapshot }): void {
    const { snapshot, ...flags } = patch;
    if (snapshot !== undefined) {
      this.current = snapshot;
    }
    this.flags = { ...this.flags, ...flags };
    for (const listener of this.listeners) {
      listener();
    }
  }

  get surfaceId(): ValueOf<'surfaceId'> {
    return unused('surfaceId');
  }

  get pending(): ValueOf<'pending'> {
    return unused('pending');
  }

  get generation(): ValueOf<'generation'> {
    return unused('generation');
  }

  get editedCount(): ValueOf<'editedCount'> {
    return unused('editedCount');
  }

  edit(...args: Parameters<Real['edit']>): ValueOf<'edit'> {
    void args;
    return unused('edit');
  }

  reset(...args: Parameters<Real['reset']>): ValueOf<'reset'> {
    void args;
    return unused('reset');
  }

  requestResetAll(): ValueOf<'requestResetAll'> {
    return unused('requestResetAll');
  }

  confirmResetAll(): ValueOf<'confirmResetAll'> {
    return unused('confirmResetAll');
  }

  beginComposition(...args: Parameters<Real['beginComposition']>): ValueOf<'beginComposition'> {
    void args;
    unused('beginComposition');
  }

  updateComposition(...args: Parameters<Real['updateComposition']>): ValueOf<'updateComposition'> {
    void args;
    unused('updateComposition');
  }

  endComposition(...args: Parameters<Real['endComposition']>): ValueOf<'endComposition'> {
    void args;
    return unused('endComposition');
  }

  /** 取消组字：清掉组字状态，不写入任何文字。 */
  cancelComposition(path: string): void {
    if (this.flags.composing !== path) {
      return;
    }
    this.update({ composing: null, composingText: null });
  }

  blur(...args: Parameters<Real['blur']>): ValueOf<'blur'> {
    void args;
    unused('blur');
  }

  flush(): ValueOf<'flush'> {
    return unused('flush');
  }

  applyRemote(): ValueOf<'applyRemote'> {
    return unused('applyRemote');
  }

  resolveConflict(): ValueOf<'resolveConflict'> {
    return unused('resolveConflict');
  }
}

/**
 * 编译期核对，不产生运行时代码：真实接口的每个公开成员在假控制器上都有同名实现；
 * 接口新增成员而这里没有补占位时，true 不再可赋值，类型检查即报错。
 */
export declare const coversController: Exclude<keyof Real, keyof FakeSurfaceController> extends never ? true : never;

/** 以真实控制器的类型交出假控制器；断言只发生在这一处。 */
export function asController(fake: FakeSurfaceController): SurfaceController {
  return fake as unknown as SurfaceController;
}

/** 直接交出可直接交给 SurfaceView 的假控制器。 */
export function fakeController(snapshot: SurfaceSnapshot, flags: Partial<FakeFlags> = {}): SurfaceController {
  return asController(new FakeSurfaceController(snapshot, flags));
}
