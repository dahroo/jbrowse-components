import Plugin from '@jbrowse/core/Plugin'
import PluginManager from '@jbrowse/core/PluginManager'
import {
  ConfigurationReference,
  ConfigurationSchema,
} from '@jbrowse/core/configuration'
import {
  BaseViewModel,
  DisplayType,
  TrackType,
  ViewType,
  createBaseTrackConfig,
  createBaseTrackModel,
} from '@jbrowse/core/pluggableElementTypes'
import { ElementId } from '@jbrowse/core/util/types/mst'
import { types } from '@jbrowse/mobx-state-tree'

import { MultipleViewsSessionMixin } from './MultipleViews.ts'
import { TracksManagerSessionMixin } from './Tracks.ts'

import type { AnyConfigurationSchemaType } from '@jbrowse/core/configuration'
import type { IAnyStateTreeNode } from '@jbrowse/mobx-state-tree'

function setup(onUnrelatedInstantiate?: () => void) {
  let trackConfigSchema!: AnyConfigurationSchemaType

  class TestPlugin extends Plugin {
    name = 'RefMgmtTestPlugin'

    install(pluginManager: PluginManager) {
      const displayConfigSchema = ConfigurationSchema(
        'FakeDisplay',
        {},
        { explicitIdentifier: 'displayId' },
      )
      pluginManager.addDisplayType(
        () =>
          new DisplayType({
            name: 'FakeDisplay',
            configSchema: displayConfigSchema,
            stateModel: types
              .model('FakeDisplay', {
                id: ElementId,
                type: types.literal('FakeDisplay'),
                configuration: ConfigurationReference(displayConfigSchema),
              })
              .actions(() => ({
                afterCreate() {
                  onUnrelatedInstantiate?.()
                },
              })),
            trackType: 'FakeTrack',
            viewType: 'FakeTrackView',
            ReactComponent: () => null,
          }),
      )

      const baseTrack = createBaseTrackConfig(pluginManager)
      trackConfigSchema = ConfigurationSchema(
        'FakeTrack',
        { adapter: pluginManager.pluggableConfigSchemaType('adapter') },
        { baseConfiguration: baseTrack, explicitIdentifier: 'trackId' },
      )
      pluginManager.addTrackType(
        () =>
          new TrackType({
            name: 'FakeTrack',
            configSchema: trackConfigSchema,
            stateModel: createBaseTrackModel(
              pluginManager,
              'FakeTrack',
              trackConfigSchema,
            ),
          }),
      )

      pluginManager.addViewType(
        () =>
          new ViewType({
            name: 'FakeTrackView',
            stateModel: types
              .compose(
                'FakeTrackView',
                BaseViewModel,
                types.model({
                  type: types.literal('FakeTrackView'),
                  tracks: types.array(
                    pluginManager.pluggableMstType('track', 'stateModel'),
                  ),
                }),
              )
              .actions(self => ({
                hideTrack(trackId: string) {
                  const idx = self.tracks.findIndex(
                    t => t.configuration.trackId === trackId,
                  )
                  if (idx !== -1) {
                    self.tracks.splice(idx, 1)
                  }
                },
              })),
            ReactComponent: () => null,
          }),
      )
    }
  }

  const pluginManager = new PluginManager([new TestPlugin()])
    .createPluggableElements()
    .configure()

  const TrackSchema = pluginManager.pluggableConfigSchemaType('track')
  const JBrowseModel = types
    .model('JBrowse', {
      tracks: types.array(TrackSchema),
      configuration: ConfigurationSchema('Root', {}),
    })
    .actions(self => ({
      addTrackConf() {},
      updateTrackConf() {},
      deleteTrackConf(conf: { trackId: string }) {
        const idx = self.tracks.findIndex(t => t.trackId === conf.trackId)
        if (idx !== -1) {
          self.tracks.splice(idx, 1)
          return true
        }
        return false
      },
    }))

  const SessionModel = types
    .compose(
      TracksManagerSessionMixin(pluginManager),
      MultipleViewsSessionMixin(pluginManager),
      types.model({
        otherViewRef: types.safeReference(
          pluginManager.pluggableMstType('view', 'stateModel'),
        ),
      }),
    )
    .views(() => ({
      get assemblies() {
        return []
      },
    }))

  const RootModel = types
    .model('Root', {
      jbrowse: JBrowseModel,
      session: SessionModel,
    })
    .volatile(() => ({
      adminMode: true,
    }))

  return { pluginManager, RootModel }
}

test('getReferring finds uninstantiated track entries without instantiating unrelated branches', () => {
  let displayCreated = 0
  const { pluginManager, RootModel } = setup(() => {
    displayCreated += 1
  })

  const root = RootModel.create(
    {
      jbrowse: {
        tracks: [
          { trackId: 'target_track', type: 'FakeTrack' },
          { trackId: 'other_track', type: 'FakeTrack' },
        ],
      },
      session: {
        name: 'test',
        // Collides with trackId 'target_track' on a non-track safeReference
        otherViewRef: 'target_track',
        views: [
          {
            id: 'target_track',
            type: 'FakeTrackView',
            tracks: [
              {
                id: 'e1',
                type: 'FakeTrack',
                configuration: 'target_track',
                displays: [
                  {
                    id: 'd1',
                    type: 'FakeDisplay',
                    configuration: 'target_track',
                  },
                ],
              },
              {
                id: 'e2',
                type: 'FakeTrack',
                configuration: 'other_track',
                displays: [
                  {
                    id: 'd2',
                    type: 'FakeDisplay',
                    configuration: 'other_display',
                  },
                ],
              },
            ],
          },
        ],
      },
    },
    { pluginManager },
  )

  expect(root.session.getReferringMultiple([])).toEqual(new Map())

  // Neither view.tracks entry nor any display has been accessed yet.
  const refs = root.session.getReferring('target_track')
  expect(refs).toHaveLength(1)
  expect(refs[0]!.key).toBe('configuration')
  expect((refs[0]!.node as IAnyStateTreeNode & { id: string }).id).toBe('e1')
  expect(displayCreated).toBe(0)

  // Deleting target_track removes the uninstantiated track entry cleanly.
  root.session.deleteTrackConf({ trackId: 'target_track' })
  expect(root.jbrowse.tracks.map(t => t.trackId)).toEqual(['other_track'])
  expect(
    (root.session.views[0] as unknown as { tracks: unknown[] }).tracks,
  ).toHaveLength(1)
  expect(displayCreated).toBe(0)
})
