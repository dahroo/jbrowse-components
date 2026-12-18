import {
  getContainingView,
  isSessionModelWithWidgets,
} from '@jbrowse/core/util'
import {
  asArrayType,
  asMapType,
  asModelType,
  getMembers,
  getParent,
  getPropertyMembers,
  getSnapshot,
  getType,
  getUnionSubtypes,
  hasParent,
  isReferenceType,
  isUnionType,
  joinJsonPath,
  resolvePath,
  types,
  unwrapType,
} from '@jbrowse/mobx-state-tree'

import { isRecord } from '../snapshotUtils.ts'

import type PluginManager from '@jbrowse/core/PluginManager'
import type { TrackViewModel } from '@jbrowse/core/util'
import type {
  IAnyModelType,
  IAnyStateTreeNode,
  IAnyType,
  Instance,
} from '@jbrowse/mobx-state-tree'

export interface ReferringNode {
  node: IAnyStateTreeNode
  key: string
}

type ContainerType = IAnyType & { getChildType(): IAnyType }
type TrackRefKind = 'track' | 'other' | 'unknown'

function containerType(type: IAnyType): ContainerType | undefined {
  const unwrapped = unwrapType(type)
  if (isUnionType(unwrapped)) {
    for (const member of getUnionSubtypes(unwrapped)) {
      const found = containerType(member)
      if (found) {
        return found
      }
    }
    return undefined
  }
  return asArrayType(unwrapped) ?? asMapType(unwrapped)
}

function collectUnionModels(
  type: IAnyType,
  out: IAnyModelType[],
  seen: Set<IAnyType>,
) {
  const unwrapped = unwrapType(type)
  if (seen.has(unwrapped)) {
    return
  }
  seen.add(unwrapped)
  if (isUnionType(unwrapped)) {
    for (const member of getUnionSubtypes(unwrapped)) {
      collectUnionModels(member, out, seen)
    }
    return
  }
  const model = asModelType(unwrapped)
  if (model) {
    out.push(model)
  }
}

function concreteModel(type: IAnyType, value: Record<string, unknown>) {
  const unwrapped = unwrapType(type)
  if (isUnionType(unwrapped)) {
    const members: IAnyModelType[] = []
    collectUnionModels(unwrapped, members, new Set())
    if (members.length === 1) {
      return members[0]
    }
    const byType = members.find(
      m =>
        (
          getPropertyMembers(m).properties.type as
            | { value?: unknown }
            | undefined
        )?.value === value.type,
    )
    return byType ?? members.find(m => m.is(value))
  }
  return asModelType(unwrapped)
}

function trackReferenceKind(type: IAnyType): TrackRefKind {
  const unwrapped = unwrapType(type)
  if (isUnionType(unwrapped)) {
    const models: IAnyModelType[] = []
    collectUnionModels(unwrapped, models, new Set())
    if (models.length > 0) {
      if (models.some(m => m.identifierAttribute === 'trackId')) {
        return 'track'
      }
      if (models.every(m => m.identifierAttribute !== undefined)) {
        return 'other'
      }
    }
  } else {
    const model = asModelType(unwrapped)
    if (model?.identifierAttribute === 'trackId') {
      return 'track'
    }
    if (model?.identifierAttribute !== undefined) {
      return 'other'
    }
  }
  return 'unknown'
}

function createTypeMayContainTrackReference() {
  const cache = new Map<IAnyType, boolean>()
  const visiting = new Set<IAnyType>()

  function check(type: IAnyType): { found: boolean; hitCycle: boolean } {
    const unwrapped = unwrapType(type)
    const cached = cache.get(unwrapped)
    if (cached !== undefined) {
      return { found: cached, hitCycle: false }
    }
    if (visiting.has(unwrapped)) {
      return { found: false, hitCycle: true }
    }
    if (isReferenceType(type) || isReferenceType(unwrapped)) {
      const res = trackReferenceKind(unwrapped) !== 'other'
      cache.set(unwrapped, res)
      return { found: res, hitCycle: false }
    }
    const container = containerType(unwrapped)
    if (container) {
      visiting.add(unwrapped)
      const inner = check(container.getChildType())
      visiting.delete(unwrapped)
      if (!inner.hitCycle || inner.found) {
        cache.set(unwrapped, inner.found)
      }
      return inner
    }
    if (isUnionType(unwrapped)) {
      visiting.add(unwrapped)
      let hitCycle = false
      let found = false
      for (const member of getUnionSubtypes(unwrapped)) {
        const sub = check(member)
        hitCycle ||= sub.hitCycle
        if (sub.found) {
          found = true
          break
        }
      }
      visiting.delete(unwrapped)
      if (!hitCycle || found) {
        cache.set(unwrapped, found)
      }
      return { found, hitCycle }
    }
    const model = asModelType(unwrapped)
    if (model) {
      visiting.add(unwrapped)
      let hitCycle = false
      let found = false
      for (const propType of Object.values(
        getPropertyMembers(model).properties,
      )) {
        const sub = check(propType)
        hitCycle ||= sub.hitCycle
        if (sub.found) {
          found = true
          break
        }
      }
      visiting.delete(unwrapped)
      if (!hitCycle || found) {
        cache.set(unwrapped, found)
      }
      return { found, hitCycle }
    }
    cache.set(unwrapped, false)
    return { found: false, hitCycle: false }
  }

  return (type: IAnyType) => check(type).found
}

/**
 * #stateModel ReferenceManagementSessionMixin
 * Adds to a session a lookup of the views and widgets that refer to a track,
 * and an action that hides the track in those views and closes those widgets.
 */
export function ReferenceManagementSessionMixin(_pluginManager: PluginManager) {
  return types
    .model('ReferenceManagementSessionMixin', {})
    .views(self => ({
      /**
       * #method
       * Find the nodes holding a `types.reference` that resolves to each
       * requested trackId (a view's track entry, a config editor widget).
       * Reads snapshots rather than walking MST's live node graph, so an
       * uninstantiated child is still found without instantiating unrelated
       * branches.
       */
      getReferringMultiple(trackIds: string[]): Map<string, ReferringNode[]> {
        const ids = new Set(trackIds)
        const result = new Map<string, ReferringNode[]>()
        if (ids.size === 0) {
          return result
        }
        const treeRoot = hasParent(self) ? getParent(self) : self
        const mayContainRef = createTypeMayContainTrackReference()

        const record = (
          id: string,
          path: string[],
          key: string,
          kind: TrackRefKind,
        ) => {
          const node: IAnyStateTreeNode | undefined = resolvePath(
            treeRoot,
            joinJsonPath(path),
          )
          if (!node) {
            return
          }
          if (kind === 'unknown') {
            const resolvedId = (
              node as Record<string, { trackId?: string } | undefined>
            )[key]?.trackId
            if (resolvedId !== id) {
              return
            }
          }
          const existing = result.get(id) ?? []
          existing.push({ node, key })
          result.set(id, existing)
        }

        const walkSnapshotValue = (
          value: unknown,
          type: IAnyType,
          path: string[],
        ) => {
          if (value === undefined || value === null || !mayContainRef(type)) {
            return
          }
          const container = containerType(type)
          if (container) {
            const childType = container.getChildType()
            if (!mayContainRef(childType)) {
              return
            }
            if (Array.isArray(value)) {
              for (let i = 0; i < value.length; i++) {
                walkSnapshotValue(value[i], childType, [...path, String(i)])
              }
            } else if (isRecord(value)) {
              for (const [k, v] of Object.entries(value)) {
                walkSnapshotValue(v, childType, [...path, k])
              }
            }
            return
          }
          if (!isRecord(value)) {
            return
          }
          const model = concreteModel(type, value)
          if (!model) {
            return
          }
          for (const [key, propType] of Object.entries(
            getPropertyMembers(model).properties,
          )) {
            const propVal = value[key]
            if (propVal === undefined || propVal === null) {
              continue
            }
            if (isReferenceType(propType)) {
              const kind = trackReferenceKind(propType)
              if (kind === 'other') {
                continue
              }
              const candidateId =
                typeof propVal === 'string'
                  ? propVal
                  : isRecord(propVal) && typeof propVal.trackId === 'string'
                    ? propVal.trackId
                    : undefined
              if (candidateId !== undefined && ids.has(candidateId)) {
                record(candidateId, path, key, kind)
              }
              continue
            }
            walkSnapshotValue(propVal, propType, [...path, key])
          }
        }

        const walkLiveNode = (node: IAnyStateTreeNode, path: string[]) => {
          const type = getType(node)
          if (!mayContainRef(type)) {
            return
          }
          for (const [key, propType] of Object.entries(
            getMembers(node).properties,
          )) {
            if (!mayContainRef(propType)) {
              continue
            }
            const child = (node as Record<string, unknown>)[key]
            if (child === undefined || child === null) {
              continue
            }
            if (child === self) {
              walkLiveNode(self, [...path, key])
            } else if (isReferenceType(propType)) {
              const kind = trackReferenceKind(propType)
              if (kind === 'other') {
                continue
              }
              const refId =
                typeof child === 'object' && 'trackId' in child
                  ? (child as { trackId?: unknown }).trackId
                  : undefined
              if (typeof refId === 'string' && ids.has(refId)) {
                const existing = result.get(refId) ?? []
                existing.push({ node, key })
                result.set(refId, existing)
              }
            } else {
              walkSnapshotValue(
                getSnapshot(child as IAnyStateTreeNode),
                propType,
                [...path, key],
              )
            }
          }
        }

        walkLiveNode(treeRoot, [])
        return result
      },
    }))
    .views(self => ({
      /**
       * #method
       * The nodes currently referring to `trackId` (see getReferringMultiple).
       */
      getReferring(trackId: string): ReferringNode[] {
        return self.getReferringMultiple([trackId]).get(trackId) ?? []
      },
    }))
    .actions(self => ({
      /**
       * #action
       * Remove `trackId` from every view referring to it and close any config
       * editor widget open on it. Runs immediately: the walk that produced
       * `referring` has finished, so mutating those views here is safe.
       */
      dereferenceTrack(trackId: string, referring: ReferringNode[]) {
        for (const { node } of referring) {
          let view: TrackViewModel | undefined
          try {
            view = getContainingView(node) as TrackViewModel
          } catch {
            // node isn't contained in a view (e.g. it's a widget)
          }
          const widget =
            isSessionModelWithWidgets(self) && self.widgets.has(node.id)
          if (view) {
            view.hideTrack(trackId)
          } else if (widget) {
            self.hideWidget(node)
          } else {
            throw new Error(
              `node still refers to track ${trackId}: ${JSON.stringify(
                getSnapshot(node),
              )}`,
            )
          }
        }
      },
    }))
}

/** Session mixin MST type for a session that manages multiple views */
export type SessionWithReferenceManagementType = ReturnType<
  typeof ReferenceManagementSessionMixin
>

/** Instance of a session with MST reference management (`getReferring()`, `dereferenceTrack()`)  */
export type SessionWithReferenceManagement =
  Instance<SessionWithReferenceManagementType>
