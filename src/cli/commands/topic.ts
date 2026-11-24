import { defineCommand } from 'citty'
import {
  renderSuperTopicCategoryListMarkdown,
  renderSuperTopicListMarkdown,
} from '~/models/view/Collections'
import { createPrinter, outputFormatArg } from '../output'
import { parsePositiveInt } from '../parseArgs'
import { cookieArg, createSDK, streamLimitArg, streamRangeFromArgs } from '../shared'

export const topicCates = defineCommand({
  meta: { name: 'cates', description: '获取超话分类（sort_id 来源）' },
  args: {
    ...outputFormatArg,
    ...cookieArg,
  },
  async run({ args }) {
    const print = createPrinter(args)
    const categories = await createSDK(args).topics.cates()
    print(categories, {
      markdown: value => renderSuperTopicCategoryListMarkdown(value),
    })
  },
})

export const topicList = defineCommand({
  meta: { name: 'list', description: '获取一页超话列表 / 关键词搜索' },
  args: {
    'sort-id': { type: 'string', description: '分类 id（来自 topic cates）' },
    'keyword': { type: 'string', description: '关键词（非空时按关键词搜索）' },
    'page': { type: 'string', description: '页码（可选，从 1 开始）' },
    ...outputFormatArg,
    ...cookieArg,
  },
  async run({ args }) {
    const print = createPrinter(args)
    const result = await createSDK(args).topics.list({
      sortId: parsePositiveInt(args['sort-id']),
      keyword: args.keyword,
      page: parsePositiveInt(args.page),
    })
    print(result, {
      markdown: value => renderSuperTopicListMarkdown(value.topics, {
        title: args.keyword
          ? `超话搜索：${args.keyword}`
          : '超话列表',
        notes: [
          `下一页页码：${value.page}`,
          `还有更多：${value.hasMore ? '是' : '否'}`,
          ...(value.totalPages !== undefined
            ? [`总页数：${value.totalPages}`]
            : []),
        ],
      }),
    })
  },
})

export const topicStream = defineCommand({
  meta: { name: 'stream', description: '流式遍历超话列表 / 搜索结果（page 游标 + 去重）' },
  args: {
    'sort-id': { type: 'string', description: '分类 id（来自 topic cates）' },
    'keyword': { type: 'string', description: '关键词（非空时按关键词搜索）' },
    'page': { type: 'string', description: '起始页码（可选，从 1 开始）' },
    'max-pages': { type: 'string', description: '最多翻页数（可选，默认不限）' },
    ...streamLimitArg,
    ...cookieArg,
  },
  async run({ args }) {
    let count = 0
    for await (const topic of createSDK(args).topics.stream({
      sortId: parsePositiveInt(args['sort-id']),
      keyword: args.keyword,
      page: parsePositiveInt(args.page),
      maxPages: parsePositiveInt(args['max-pages']),
      maxItems: streamRangeFromArgs(args).maxItems,
      onProgress: (progress) => {
        console.log(JSON.stringify({ event: 'progress', ...progress }))
      },
    })) {
      count += 1
      console.log(JSON.stringify({ event: 'item', count, topic }))
    }
    console.log(JSON.stringify({ event: 'done', count }))
  },
})
