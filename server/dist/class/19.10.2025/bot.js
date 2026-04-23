"use strict";
var __importDefault =
  (this && this.__importDefault) ||
  function (mod) {
    return mod && mod.__esModule ? mod : { default: mod };
  };
Object.defineProperty(exports, "__esModule", { value: true });
exports.Bot = void 0;
const uuid_1 = require("uuid");
const constant_1 = require("../constants/constant");
const helper_1 = require("../helper");
const logger_1 = require("../logger");
const mock_1 = require("../mock");
const auto_active_config_service_1 = __importDefault(require("../services/auto-active-config.service"));
const coin_price_1am_service_1 = __importDefault(require("../services/coin-price-1am.service"));
const market_order_chain_service_1 = __importDefault(require("../services/market-order-chain.service"));
const market_order_piece_service_1 = __importDefault(require("../services/market-order-piece.service"));
const my_binance_service_1 = require("../services/my-binance.service");
const helper_2 = require("../ultils/helper");
const cache_1 = require("./cache");
class Bot {
  isActive;
  activeInterval;
  checkDeactiveInterval;
  isAbleToStop;
  logger;
  botCache;
  binanceService;
  coinService;
  isAutoActiveOn;
  autoActiveConfig;
  autoActiveInterval;
  constructor() {
    this.logger = new logger_1.Logger();
    this.binanceService = new my_binance_service_1.MyBinanceService();
    this.coinService = new coin_price_1am_service_1.default();
    this.isActive = false;
    this.isAutoActiveOn = false;
    this.isAbleToStop = false;
    this.activeInterval = null;
    this.checkDeactiveInterval = null;
    this.autoActiveInterval = null;
    this.logger.debugAndLog("BOT: initialized! --you may see this message twices it mean both TEST and PROD successfully intialized");
  }
  getActiveStatus() {
    return this.isActive;
  }
  setActiveStatus(isActive) {
    this.isActive = isActive;
  }
  async getSymbolPricesStart() {
    const symbolPrices = await this.coinService.list();
    const symbolPricesAfterMap = symbolPrices.map((price) => ({
      symbol: price.symbol,
      tickerPrice: price.price,
      marketPrice: price.mark_price,
    }));
    return symbolPricesAfterMap;
  }
  async initCache() {
    const symbolStartPrices = await this.getSymbolPricesStart();
    const symbolCurrentPrices = await this.binanceService.getSymbolPrices();
    const positions = await this.binanceService.getPositions();
    const exchangeInfo = await this.binanceService.getExchangeInfo();
    const config = await market_order_chain_service_1.default.getOpeningChain();
    if (!config) throw Error(`BOT_PROD: config not found, bot cannot activate`);
    const ableSymbols = constant_1.IS_LIMIT_SYMBOL ? mock_1.LIMIT_SYMBOLS : symbolStartPrices.map((symPri) => symPri.symbol); // limit symbol when test in testnet
    this.botCache = new cache_1.BotCache(symbolStartPrices, symbolCurrentPrices, positions, exchangeInfo.symbols, config, ableSymbols);
    this.logger.debugAndLog("BOT_PROD: cache initialzed !");
  }
  /**
   * activate
   */
  async activate(config) {
    const isActivating = this.getActiveStatus();
    if (isActivating) throw new Error("[ERROR] BOT_PROD: bot now is activating!");
    // update active status
    this.setActiveStatus(true);
    // create new chain by config params
    await market_order_chain_service_1.default.create(config);
    // wait cache init completee
    await this.initCache();
    // check botCache null or not
    if (!this.botCache) {
      throw new Error(`[ERROR] BOT_PROD: Bot cache is nullish, please check!`);
    }
    // update self statistic and intervals
    this.botCache.startSelfUpdateCache();
    this.activeInterval = setInterval(() => this.evaluateAndMakeOrder(), constant_1.BOT_RUN_INTERVAL);
    this.checkDeactiveInterval = setInterval(() => this.tickCheckDeactive(), 2000);
    // logger
    this.logger.debugAndLog("BOT_PROD: activated!");
    // update active status
    this.setActiveStatus(true);
  }
  /**
   * deactivate
   */
  async deactivate(stop_reason = null) {
    // check botCache nullish or not
    if (!this.botCache) {
      throw new Error(`[ERROR] BOT_PROD: Bot cache is nullish, please check!`);
    }
    // update statistics and intervals
    this.botCache.stopSelfUpdateCache();
    clearInterval(this.checkDeactiveInterval ?? undefined);
    clearInterval(this.activeInterval ?? undefined); // clearInterval arg type is silly
    // update db
    await this.closeOpeningChain(this.botCache.getBotConfig().id, stop_reason);
    // close all positions
    const closeResults = await this.binanceService.closeAllPositions();
    this.logger.debugAndLog(`BOT_PROD: Close_Positions - success: ${closeResults.success} ; failure: ${closeResults.failure}`);
    // remove cache
    this.botCache = null;
    this.logger.debugAndLog("BOT_PROD: deactivated!");
    // emit to client
    global.wsServerInstance.emit("bot-quit", "bot completly deactivated!");
    // update active status
    this.setActiveStatus(false);
  }
  async tickCheckDeactive() {
    try {
      // BEFORE START_REQUEST, if create_order request is not yet done => cancel
      if (!this.isAbleToStop) return;
      // call rest api get positions
      const positions = await this.binanceService.getPositions();
      // side effiect: emit to client
      global.wsServerInstance.emit("ws-position-info", positions);
      // AFTER RECEIVED_RESPONSE, if create_order request not yet done => cancel
      if (!this.isAbleToStop) return;
      // check botCache null or not
      if (!this.botCache) {
        throw new Error(`[ERROR] BOT_PROD: Bot cache is nullish, please check!`);
      }
      // side effect update positionsMap cache for other calculation
      this.botCache.updatePositionsMap(positions);
      // get and process config data
      const botConfig = this.botCache.getBotConfig();
      const { pnl_to_stop, max_pnl_start, max_pnl_threshold_to_quit, is_max_pnl_start_reached } = botConfig;
      const totalUnrlPnl = this.calculateUnrlPnl(positions);
      const stopUnrlPnl = parseFloat(pnl_to_stop);
      // take profit process
      let isAbleTakeProfit = false;
      let isAbleCutLoss = false;
      if (totalUnrlPnl > parseFloat(max_pnl_start)) {
        this.botCache.updateBotConfig("max_pnl_start", totalUnrlPnl.toFixed(2));
        if (!is_max_pnl_start_reached) {
          this.botCache.updateBotConfig("is_max_pnl_start_reached", true);
          // other logger
          this.logger.debugAndLog(`BOT_PROD: max_pnl_start is reached, now TOTAL_UNRL_PNL = ${totalUnrlPnl} MAX_PNL_START = ${max_pnl_start}`);
        }
      }
      if (is_max_pnl_start_reached) {
        if (totalUnrlPnl < parseFloat(max_pnl_threshold_to_quit) * parseFloat(max_pnl_start)) isAbleTakeProfit = true;
      }
      // process when need cutloss
      if (totalUnrlPnl < stopUnrlPnl) isAbleCutLoss = true;
      // logger debug
      this.logger.log(`TOTAL_UNRL_PNL: ${totalUnrlPnl}`);
      // condition reach => deactivate
      let reason = "";
      const shouldDeactivate = isAbleCutLoss || isAbleTakeProfit;
      if (shouldDeactivate) {
        if (isAbleCutLoss) {
          reason = `CUT_LOSS.. ${totalUnrlPnl} < ${stopUnrlPnl}`;
        }
        if (isAbleTakeProfit) {
          reason = `TAKE_PRFT.. ${totalUnrlPnl.toFixed(2)} < ${max_pnl_start} x ${max_pnl_threshold_to_quit}`;
        }
        this.deactivate(reason);
        // logger
        this.logger.debugAndLog(`BOT_PROD: should deactivate, REASON: ${reason}`);
      }
    } catch (error) {
      this.logger.saveError(error);
    }
  }
  calculateUnrlPnl(positions) {
    let result = 0;
    for (const position of positions) {
      result += parseFloat(position.unRealizedProfit);
    }
    return result;
  }
  async updatePositionsMapCache() {
    // AFTER create_order response received, fetch positions and update cache
    const positions = await this.binanceService.getPositions();
    this.botCache?.updatePositionsMap(positions);
    // side effect: forward to client
    global.wsServerInstance.emit("ws-position-info", positions);
  }
  calculateTotalPositions(positions) {
    let totalPositions = 0;
    let uniqueSymbols = new Set();
    for (const position of positions) {
      const positionAmt = Math.abs(parseFloat(position.positionAmt));
      if (positionAmt > 0) {
        uniqueSymbols.add(position.symbol);
      }
      totalPositions += positionAmt;
    }
    return { totalPositions, totalCoins: uniqueSymbols.size };
  }
  async evaluateAndMakeOrder() {
    try {
      // skip if dont have cache
      if (!this.botCache) {
        this.logger.saveError(Error(`BOT_PROD: cache is nullish, please check!`));
        return;
      }
      // gen params to place order
      const positions = await this.binanceService.getPositions();
      const totalUnrlPnl = this.calculateUnrlPnl(positions);
      const { totalPositions, totalCoins } = this.calculateTotalPositions(positions);
      const orderInfos = this.genOrderInfo(totalUnrlPnl, totalPositions, totalCoins);
      
      if (orderInfos.length === 0) return;
      // constrain limit to avoid too many orders error
      const limitNumberOfOrders = 1;
      const trimOrderInfos = [...orderInfos.slice(0, limitNumberOfOrders)];
            // update cache
            for (const orderInfo of trimOrderInfos) {
                this.botCache.updateOrderInfoMap(orderInfo);
            }
            // make order
            const newOrderPromises = trimOrderInfos.map(({ symbol, side, quantity, arbitraryId }) => this.binanceService.createMarketOrder(symbol, side, quantity, arbitraryId));
            // START create_order request - lock don't allow deactivate
      this.isAbleToStop = false;
      const startTime = Date.now();
      const newOrderResponses = await Promise.all(newOrderPromises);
      // AFTER create_order response received
      // debug time to receive response
      const responseTime = Date.now() - startTime;
      this.logger.debugAndLog(`BOT_PROD: waited for response ${responseTime} ms`);
      // unlock allow deactivate
      this.isAbleToStop = true;
      // check cache again
      if (!this.botCache) {
        this.logger.saveError(Error(`BOT_PROD: cache is nullish, please check!`));
        return;
      }
      // update positionsMap cache
      this.updatePositionsMapCache();
      // handle response
      for (const response of newOrderResponses) {
        try {
          if (!response) continue;
          const id = response.clientOrderId;
          const orderInfo = this.botCache.getOrderInfo(id);
          if (!orderInfo) {
            throw new Error(`BOT_PROD: OrderInfo not found in cache, id= ${id} ${JSON.stringify(orderInfo)}`);
          }
          const { side: direction, quantity, symbol, price, percentChange, reason } = orderInfo;
          // handle success or error
          if ((0, helper_2.isBinanceError)(response)) {
            // error: remove from able symbols, log
            const { code, msg } = response;
            this.logger.debugAndLog(`BOT_PROD: [ERROR] ${direction} ${quantity} ${symbol} - ${code} ${msg}`);
            if ((0, helper_2.isInErrorCodeToRemove)(code) && this.botCache.isSymbolPositionAmtZero(symbol)) {
              this.botCache.removeAbleSymbol(symbol);
              const remainNumOfAbleSymbols = this.botCache.getAbleSymbols().length;
              this.logger.debugAndLog(`BOT_PROD: Removed ${symbol} from able symbol, remain ${remainNumOfAbleSymbols} symbol`);
            }
          } else {
            // success
            // logger
            this.logger.debugAndLog(`BOT_PROD: NEW-ORDER: ${id} - ${direction} ${quantity} ${symbol}`);
            // 1. Save to cache
            this.botCache.updateOrderPiecesOfSymbol(symbol, orderInfo);
            // 2. Update database
            const { id: market_order_chains_id } = this.botCache.getBotConfig();
            const pieceParams = {
              id,
              market_order_chains_id,
              direction,
              quantity: quantity.toString(),
              symbol,
              price,
              percent_change: percentChange,
              total_balance: "0.00",
              transaction_size: (quantity * parseFloat(price)).toString(),
              reason: reason,
            };
            market_order_piece_service_1.default.create(pieceParams);
            // 3. Reset pnlManging if order is TAKE_PRFT order
            if (orderInfo.isTakePrft === true) {
              this.botCache.updateSymbolPnlManaging(symbol, "is_max_pnl_start_reached", false);
              this.botCache.updateSymbolPnlManaging(symbol, "max_pnl_start", this.botCache.getBotConfig().symbol_max_pnl_start);
            }
            // 4. Emit to client
            global.wsServerInstance.emit("new-order-placed", pieceParams);
          }
        } catch (error) {
          this.logger.saveError(error);
        }
      }
    } catch (error) {
      this.logger.saveError(error);
    }
  }
  genOrderInfo(totalUnrlPnl, totalPositions, totalCoins) {
    if (!this.botCache) {
      return [];
    }
    const orderInfos = [];
    const ableSymbols = this.botCache.getAbleSymbols();
    for (let symbol of ableSymbols) {
      try {
        // get cache data
        const currPrice = this.botCache.getSymbolCurrentPrice(symbol);
        if (!currPrice) continue;
        const startPrice = this.botCache.getSymbolStartPrice(symbol);
        const prevOrderPrice = this.botCache.getSymbolPrevPrice(symbol);
        const botConfig = this.botCache.getBotConfig();
        const symbolOrders = this.botCache.getOrdersOfSymbol(symbol);
        const symbolPosition = this.botCache.getSymbolPosition(symbol);
        const symbolPnlManaging = this.botCache.getSymbolPnlManaging(symbol);
        const exchangeInfoSymbolsMap = this.botCache.getExchangeInfoSymbolsMap();
        const { percent_to_buy, percent_to_first_buy, percent_to_sell, transaction_size_start } = botConfig;
        // process cache data
        const currMarketPriceNumber = parseFloat(currPrice.marketPrice);
        const startMarketPriceNumber = parseFloat(startPrice.marketPrice);
        const prevOrderPriceNumber = parseFloat(prevOrderPrice);
        const percentToFirstBuyNumber = parseFloat(percent_to_first_buy);
        const percentToBuyNumber = parseFloat(percent_to_buy);
        const percentToSellNumber = parseFloat(percent_to_sell);
        const transactionSizeStartNumber = transaction_size_start;
        const symbolPositionAmt = symbolPosition?.positionAmt;
        const symbolPositionAmtNumber = parseFloat(symbolPositionAmt) || 0; // (1)0 or (2)number>0
        const symbolPositionUnrlPnl = symbolPosition?.unRealizedProfit;
        const symbolPositionUnrlPnlNumber = parseFloat(symbolPositionUnrlPnl) || 0; // (1)0 or (2)number>0
        const symbolMaxPnlStart = symbolPnlManaging?.max_pnl_start;
        const symbolMaxPnlStartNumber = parseFloat(symbolMaxPnlStart); // (1)Nan or (2)number
        const isSymbolMaxPnlStartReached = symbolPnlManaging?.is_max_pnl_start_reached; // (1)undefined or (2)boolean
        const symbolMaxPnlThreshold = parseFloat(botConfig.symbol_max_pnl_threshold);
        const symbolPnlToCutlossNumber = parseFloat(botConfig.symbol_pnl_to_cutloss);
        // take-profit and cut-loss for invidual symbol
        let isSymbolAbleTakeProfit = false;
        let isSymbolAbleCutloss = false;
        let reason = null;
        if (symbolPositionUnrlPnlNumber < symbolPnlToCutlossNumber) {
          isSymbolAbleTakeProfit = true;
          reason = `CUT_LOSS: ${symbolPositionUnrlPnlNumber} < ${symbolPnlToCutlossNumber}`;
        }
        if (!isSymbolMaxPnlStartReached) {
          if (symbolPositionUnrlPnlNumber > symbolMaxPnlStartNumber) {
            this.botCache.updateSymbolPnlManaging(symbol, "is_max_pnl_start_reached", true);
            this.botCache.updateSymbolPnlManaging(symbol, "max_pnl_start", symbolPositionUnrlPnlNumber.toString());
          }
        }
        if (isSymbolMaxPnlStartReached) {
          if (symbolPositionUnrlPnlNumber > symbolMaxPnlStartNumber) {
            this.botCache.updateSymbolPnlManaging(symbol, "max_pnl_start", symbolPositionUnrlPnlNumber.toString());
          }
          if (symbolMaxPnlStartNumber > 50 && symbolPositionUnrlPnlNumber < symbolMaxPnlStartNumber * symbolMaxPnlThreshold) {
            isSymbolAbleTakeProfit = true;
            reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber} * ${symbolMaxPnlThreshold}`;
          }
        }
        // calculate statistics
        const numberOfBuyOrders = (0, helper_1.numOfBuyOrders)(symbolOrders ?? []);
        const numberOfSellOrders = (0, helper_1.numOfSellOrders)(symbolOrders ?? []);
        const prevPriceNumber = isNaN(prevOrderPriceNumber) ? startMarketPriceNumber : prevOrderPriceNumber;
        const percentChange = (currMarketPriceNumber / prevPriceNumber - 1) * 100;
        // implement logic
        // decide direction
        let direction = "";
        const quantityStart = transactionSizeStartNumber / currMarketPriceNumber;
        let quantity = quantityStart;
        let quantity1 = quantityStart * currMarketPriceNumber;
        const isAbleToBuyCondition = isSymbolAbleCutloss && symbolPositionAmtNumber < 0;
        const isAbleToBuyCondition1 = isSymbolAbleTakeProfit && symbolPositionAmtNumber < 0;
        const isAbleToSellCondition = isSymbolAbleCutloss && symbolPositionAmtNumber > 0;
        const isAbleToSellCondition1 = isSymbolAbleTakeProfit && symbolPositionAmtNumber > 0;


        
        const isAbleToFirstBuy = ((percentChange >= 2 && totalCoins < percentToSellNumber && numberOfBuyOrders === 0 && symbolPositionAmtNumber === 0) ||
								  (percentChange >= 20 && numberOfBuyOrders === 0 && symbolPositionAmtNumber === 0) ||
								  (percentChange >= 1 && numberOfBuyOrders > 0 && symbolPositionAmtNumber === 0)) ;
        const isAbleToFirstBuy1 = ((percentChange <= -10 && totalCoins < percentToSellNumber && numberOfBuyOrders === 0 && symbolPositionAmtNumber === 0) ||
								  (percentChange <= -10 && totalCoins < 2 * percentToSellNumber && symbolPositionAmtNumber === 0) ||
								  (percentChange <= -20 && totalCoins < 3 * percentToSellNumber && symbolPositionAmtNumber === 0));
        const isAbleToFirstSell = percentChange <= -100 && totalCoins < percentToSellNumber && symbolPositionAmtNumber === 0; //percentToFirstBuyNumber
		
		const isAbleToBuyMore00 = percentChange <= -200 && symbolPositionUnrlPnlNumber < -2 && symbolPositionUnrlPnlNumber > -4 && symbolPositionAmtNumber > 0 && symbolPositionAmtNumber <= quantityStart;
		const isAbleToBuyMoream1 = percentChange <= -200 && symbolPositionUnrlPnlNumber < -4 && symbolPositionUnrlPnlNumber > -8 && symbolPositionAmtNumber > quantityStart && symbolPositionAmtNumber <= 2 * quantityStart;
		const isAbleToBuyMoream2 = percentChange <= -200 && symbolPositionUnrlPnlNumber < -8 && symbolPositionUnrlPnlNumber > -16 && symbolPositionAmtNumber > 2 * quantityStart && symbolPositionAmtNumber <= 3 * quantityStart;
		const isAbleToBuyMoream3 = percentChange <= -200 && symbolPositionUnrlPnlNumber < -16 && symbolPositionUnrlPnlNumber > -25 && symbolPositionAmtNumber > 3 * quantityStart && symbolPositionAmtNumber <= 4 * quantityStart;
		const isAbleToBuyMoream4 = percentChange <= -200 && symbolPositionUnrlPnlNumber < -25 && symbolPositionUnrlPnlNumber > -45 && symbolPositionAmtNumber > 4 * quantityStart && symbolPositionAmtNumber <= 5 * quantityStart;
		const isAbleToBuyMoream5 = percentChange <= -100 && symbolPositionUnrlPnlNumber < -45 && symbolPositionUnrlPnlNumber > -64 && symbolPositionAmtNumber > 5 * quantityStart && symbolPositionAmtNumber <= 8 * quantityStart;
		const isAbleToBuyMoream6 = percentChange <= -100 && symbolPositionUnrlPnlNumber < -64 && symbolPositionUnrlPnlNumber > -128 && symbolPositionAmtNumber > 8 * quantityStart && symbolPositionAmtNumber <= 13 * quantityStart;
		const isAbleToBuyMoream7 = percentChange <= -100 && symbolPositionUnrlPnlNumber < -128 && symbolPositionUnrlPnlNumber > -256 && symbolPositionAmtNumber > 13 * quantityStart && symbolPositionAmtNumber <= 20 * quantityStart;
		const isAbleToBuyMoream8 = percentChange <= -100 && symbolPositionUnrlPnlNumber < -256 && symbolPositionUnrlPnlNumber > -512 && symbolPositionAmtNumber > 20 * quantityStart && symbolPositionAmtNumber <= 125 * quantityStart;
		const isAbleToBuyMoream9 = percentChange <= -100 && symbolPositionUnrlPnlNumber < -512 && symbolPositionAmtNumber > 0;
		
		const isAbleToSellMore00 = percentChange <= -20 && symbolPositionUnrlPnlNumber < 0 && symbolPositionAmtNumber > 0;
		
		
		const isAbleToBuyMore00am = percentChange <= -200 && symbolPositionUnrlPnlNumber < 0 && symbolPositionAmtNumber > 0 && symbolPositionAmtNumber <= 2 * quantityStart && symbolPositionAmtNumber < 6 * quantityStart;
		
		const isAbleToBuyMore001 = percentChange <= -100 && symbolPositionUnrlPnlNumber < 0 && symbolPositionAmtNumber > 0 && symbolPositionAmtNumber > 2 * quantityStart && symbolPositionAmtNumber < 50 * quantityStart;
		const isAbleToSellMore001 = percentChange >= 2000 && symbolPositionUnrlPnlNumber < 0 && symbolPositionAmtNumber < 0 && -symbolPositionAmtNumber > 2 * quantityStart && symbolPositionAmtNumber < 50 * quantityStart;
		
		const isAbleToBuyMore0011 = percentChange <= -100 && symbolPositionUnrlPnlNumber < 0 && symbolPositionAmtNumber > 0 && symbolPositionAmtNumber > 50 * quantityStart && symbolPositionAmtNumber < 100 * quantityStart;
		const isAbleToSellMore0011 = percentChange >= 2000 && symbolPositionUnrlPnlNumber < 0 && symbolPositionAmtNumber < 0 && -symbolPositionAmtNumber > 50 * quantityStart && symbolPositionAmtNumber < 100 * quantityStart;
		
		const isAbleToBuyMore00111 = percentChange <= -100 && symbolPositionUnrlPnlNumber < 0 && symbolPositionAmtNumber > 0 && symbolPositionAmtNumber > 100 * quantityStart;
		const isAbleToSellMore00111 = percentChange >= 2000 && symbolPositionUnrlPnlNumber < 0 && symbolPositionAmtNumber < 0 && -symbolPositionAmtNumber > 100 * quantityStart;
		
		
		const isAbleToBuyMore02 = percentChange >= 200 && symbolPositionUnrlPnlNumber > 0 && symbolPositionAmtNumber > 0 && symbolPositionAmtNumber < 2 * quantityStart;
		const isAbleToSellMore02 = percentChange <= -500 && symbolPositionUnrlPnlNumber > 0 && symbolPositionAmtNumber < 0 && -symbolPositionAmtNumber < 500 * quantityStart;
		
		
		const isAbleToBuyDCA1 = percentChange >= 1 && symbolPositionUnrlPnlNumber > 0.1 && symbolPositionUnrlPnlNumber < 0.3 && symbolPositionAmtNumber > 0 && symbolPositionAmtNumber < 1.5 * quantityStart;
		const isAbleToBuyDCA2 = percentChange >= 2 && symbolPositionUnrlPnlNumber > 0.5 && symbolPositionUnrlPnlNumber < 0.9 && symbolPositionAmtNumber > 0 && symbolPositionAmtNumber < 3 * quantityStart;
		const isAbleToBuyDCA3 = percentChange >= 3 && symbolPositionUnrlPnlNumber > 1.7 && symbolPositionUnrlPnlNumber < 2.5 && symbolPositionAmtNumber > 0 && symbolPositionAmtNumber < 6 * quantityStart;
		const isAbleToBuyDCA4 = percentChange >= 4 && symbolPositionUnrlPnlNumber > 5 && symbolPositionUnrlPnlNumber < 7 && symbolPositionAmtNumber > 0 && symbolPositionAmtNumber < 12 * quantityStart;
		const isAbleToBuyDCA5 = ((percentChange >= 5 && symbolPositionUnrlPnlNumber > 13 && symbolPositionUnrlPnlNumber < 16 && symbolPositionAmtNumber > 0 && symbolPositionAmtNumber < 16 * quantityStart) ||
								(percentChange >= 50 && symbolPositionUnrlPnlNumber > 199 && symbolPositionUnrlPnlNumber < 230 && symbolPositionAmtNumber > 0) ||
								(percentChange >= 50 && symbolPositionUnrlPnlNumber > 755 && symbolPositionUnrlPnlNumber < 955 && symbolPositionAmtNumber > 0));
		const isAbleToBuyDCA6 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 2424 && symbolPositionUnrlPnlNumber < 2750 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA7 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 7429 && symbolPositionUnrlPnlNumber < 8500 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA8 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 22446 && symbolPositionUnrlPnlNumber < 25000 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA9 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 67498 && symbolPositionUnrlPnlNumber < 72000 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA10 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 202000 && symbolPositionUnrlPnlNumber < 207000 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA11 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 1740000 && symbolPositionUnrlPnlNumber < 1840000 && symbolPositionAmtNumber > 0;
		
		
		const isAbleToBuyDCA12 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 5220000 && symbolPositionUnrlPnlNumber < 5320000 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA13 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 5880000 && symbolPositionUnrlPnlNumber < 5980000 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA14 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 20000000 && symbolPositionUnrlPnlNumber < 21000000 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA15 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 70000000 && symbolPositionUnrlPnlNumber < 71000000 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA16 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 250000000 && symbolPositionUnrlPnlNumber < 260000000 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA17 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 940000000 && symbolPositionUnrlPnlNumber < 950000000 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA18 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 3590000000 && symbolPositionUnrlPnlNumber < 3990000000 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA19 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 13940000000 && symbolPositionUnrlPnlNumber < 16940000000 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA20 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 55470000000 && symbolPositionUnrlPnlNumber < 57470000000 && symbolPositionAmtNumber > 0;
		const isAbleToBuyDCA21 = percentChange >= 50 && symbolPositionUnrlPnlNumber > 65470000000 && symbolPositionAmtNumber > 0;
		
		const isAbleToBuyMore022 =  ((symbolMaxPnlStartNumber > 0.1 && symbolMaxPnlStartNumber <= 0.5 && symbolPositionUnrlPnlNumber <= -5) ||
									(symbolMaxPnlStartNumber > 0.5 && symbolMaxPnlStartNumber <= 1.7 && symbolPositionUnrlPnlNumber <= 0.1) ||
									(symbolMaxPnlStartNumber > 1.7 && symbolMaxPnlStartNumber <= 2.5 && symbolPositionUnrlPnlNumber <= 0.3));
		const isAbleToBuyMore022a = ((symbolMaxPnlStartNumber > 2.5 && symbolMaxPnlStartNumber <= 5 && symbolPositionUnrlPnlNumber <= 1) ||
									(symbolMaxPnlStartNumber > 5 && symbolMaxPnlStartNumber <= 7 && symbolPositionUnrlPnlNumber <= 2));
		const chotlai30do1 = 		((symbolMaxPnlStartNumber > 7 && symbolMaxPnlStartNumber <= 13 && symbolPositionUnrlPnlNumber <= 0.5 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 13 && symbolMaxPnlStartNumber <= 16 && symbolPositionUnrlPnlNumber <= 5));
		const isAbleToBuyMore022b = ((symbolMaxPnlStartNumber > 16 && symbolMaxPnlStartNumber <= 199 && symbolPositionUnrlPnlNumber <= 0.6 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 199 && symbolMaxPnlStartNumber <= 250 && symbolPositionUnrlPnlNumber <= 100));
		const chotlai30do2 = 		((symbolMaxPnlStartNumber > 250 && symbolMaxPnlStartNumber <= 700 && symbolPositionUnrlPnlNumber <= 0.7 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 700 && symbolMaxPnlStartNumber <= 850 && symbolPositionUnrlPnlNumber <= 500));
		const chotlai30do = 		((symbolMaxPnlStartNumber >= 850 && symbolMaxPnlStartNumber <= 2134 &&  symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 2134 && symbolMaxPnlStartNumber <= 2500 && symbolPositionUnrlPnlNumber <= 1800));
		const chotlai30do3 = 		((symbolMaxPnlStartNumber >= 2500 && symbolMaxPnlStartNumber <= 6438 &&  symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 6438 && symbolMaxPnlStartNumber <= 8000 && symbolPositionUnrlPnlNumber <= 5000));
		const chotlai30doa = 		((symbolMaxPnlStartNumber >= 8000 && symbolMaxPnlStartNumber <= 19348 &&  symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 19348 && symbolMaxPnlStartNumber <= 22000 && symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber));
		const chotlai30do4 = 		((symbolMaxPnlStartNumber >= 22000 && symbolMaxPnlStartNumber <= 58000 &&  symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 58000 && symbolMaxPnlStartNumber <= 70000 && symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber));
		const chotlai30dob = 		((symbolMaxPnlStartNumber >= 70000 && symbolMaxPnlStartNumber <= 174000 &&  symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 174000 && symbolMaxPnlStartNumber <= 270000 && symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber));
		const chotlai30do5 = 		((symbolMaxPnlStartNumber >= 270000 && symbolMaxPnlStartNumber <= 1750000 &&  symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 1750000 && symbolMaxPnlStartNumber <= 2000000 && symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber));
		const chotlai30doc = 		((symbolMaxPnlStartNumber >= 2000000 && symbolMaxPnlStartNumber <= 7000000 &&  symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 7000000 && symbolMaxPnlStartNumber <= 9000000 && symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber));
		const chotlai30dod = 		((symbolMaxPnlStartNumber >= 9000000 && symbolMaxPnlStartNumber <= 20000000 &&  symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 20000000 && symbolMaxPnlStartNumber <= 40080000 && symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber));
		const chotlai30doe = 		((symbolMaxPnlStartNumber >= 40080000 && symbolMaxPnlStartNumber <= 41080000 &&  symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 41080000 && symbolMaxPnlStartNumber <= 42080000 && symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber));
		const chotlai30dof = 		((symbolMaxPnlStartNumber >= 43080000 && symbolMaxPnlStartNumber <= 44080000 &&  symbolPositionUnrlPnlNumber <= 0.8 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 44080000 && symbolMaxPnlStartNumber <= 45080000 && symbolPositionUnrlPnlNumber <= 0.9 * symbolMaxPnlStartNumber));
		const chotlai30dog = 		((symbolMaxPnlStartNumber >= 45080000 && symbolMaxPnlStartNumber <= 46080000 &&  symbolPositionUnrlPnlNumber <= 0.9 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 46080000 && symbolMaxPnlStartNumber <= 47080000 && symbolPositionUnrlPnlNumber <= 0.9 * symbolMaxPnlStartNumber));
		const chotlai30doh = 		((symbolMaxPnlStartNumber >= 47080000 && symbolMaxPnlStartNumber <= 57080000 &&  symbolPositionUnrlPnlNumber <= 0.9 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 57080000 && symbolMaxPnlStartNumber <= 97080000 && symbolPositionUnrlPnlNumber <= 0.9 * symbolMaxPnlStartNumber));
		
		const chotlai30doi = 		((symbolMaxPnlStartNumber >= 97080000 && symbolMaxPnlStartNumber <= 98080000 &&  symbolPositionUnrlPnlNumber <= 0.9 * symbolMaxPnlStartNumber) ||
									(symbolMaxPnlStartNumber > 98080000 && symbolMaxPnlStartNumber <= 198080000 && symbolPositionUnrlPnlNumber <= 0.9 * symbolMaxPnlStartNumber));
		
		const chotlai30doj = symbolMaxPnlStartNumber >= 195000000 && symbolPositionUnrlPnlNumber <= 0.9 * symbolMaxPnlStartNumber;
		
		const isAbleToSellMore022 = percentChange >= 500 && symbolPositionUnrlPnlNumber > 0 && -symbolPositionAmtNumber > 1.5 * quantityStart && -symbolPositionAmtNumber < 500 * quantityStart;
		
		const isAbleToBuyMore03 = percentChange >= 500 && symbolPositionUnrlPnlNumber > 0 && symbolPositionAmtNumber > 0 && symbolPositionAmtNumber >= 500 * quantityStart;
		const isAbleToSellMore03 = percentChange <= -100 && symbolPositionUnrlPnlNumber > 0 && symbolPositionAmtNumber < 0 && -symbolPositionAmtNumber >= 500 * quantityStart;
		
		const isAbleToBuyMore033 = percentChange <= -100 && symbolPositionUnrlPnlNumber > 0 && symbolPositionAmtNumber > 0 && symbolPositionAmtNumber >= 500 * quantityStart;
		const isAbleToSellMore033 = percentChange >= 100 && symbolPositionUnrlPnlNumber > 0 && symbolPositionAmtNumber < 0 && -symbolPositionAmtNumber >= 500 * quantityStart;
		
		const isAbleToCutLossSell =
          symbolPositionUnrlPnlNumber <= -3000 &&
          symbolPositionAmtNumber < 0 &&
          quantityStart * 1.5 < -symbolPositionAmtNumber;
		const isAbleToCutLossBuy =
          symbolPositionUnrlPnlNumber <= -5 &&
          symbolPositionAmtNumber > 0;

		const chotlai1 =
		  percentChange >= 10 &&
          symbolPositionUnrlPnlNumber >= 1000 &&
          symbolPositionAmtNumber < 0;		

		const chotlai2 =
		  percentChange >= 200 &&
		  symbolPositionUnrlPnlNumber >= 0 &&
          symbolPositionAmtNumber > 25000 * quantityStart;		        
		
        const isAbleToSell = chotlai2 || isAbleToFirstSell || isAbleToSellMore00 || isAbleToSellMore001 || isAbleToSellMore0011 || isAbleToSellMore00111 || isAbleToSellMore02 || isAbleToBuyMore022 || isAbleToBuyMore022a || isAbleToBuyMore022b || chotlai30do || chotlai30doa || chotlai30dob || chotlai30doc || chotlai30dod || chotlai30doe || chotlai30dof || chotlai30dog || chotlai30doh || chotlai30doi || chotlai30doj || chotlai30do1 || chotlai30do2 || chotlai30do3 || chotlai30do4 || chotlai30do5 || isAbleToBuyMore033 || isAbleToSellMore03 || isAbleToSellCondition || isAbleToSellCondition1 || isAbleToCutLossBuy;
        const isAbleToBuy = chotlai1 || isAbleToFirstBuy || isAbleToFirstBuy1 || isAbleToBuyMore00 || isAbleToBuyMoream1 || isAbleToBuyMoream2 || isAbleToBuyMoream3 || isAbleToBuyMoream4 || isAbleToBuyMoream5 || isAbleToBuyMoream6 || isAbleToBuyMoream7 || isAbleToBuyMoream8 || isAbleToBuyMoream9 || isAbleToBuyMore00am || isAbleToBuyMore001 || isAbleToBuyMore0011 || isAbleToBuyMore00111 || isAbleToBuyMore02 || isAbleToBuyDCA1 || isAbleToBuyDCA2 || isAbleToBuyDCA3 || isAbleToBuyDCA4 || isAbleToBuyDCA5 || isAbleToBuyDCA6 || isAbleToBuyDCA7 || isAbleToBuyDCA8 || isAbleToBuyDCA9 || isAbleToBuyDCA10 || isAbleToBuyDCA11 || isAbleToBuyDCA12 || isAbleToBuyDCA13 || isAbleToBuyDCA14 || isAbleToBuyDCA15 || isAbleToBuyDCA16 || isAbleToBuyDCA17 || isAbleToBuyDCA18 || isAbleToBuyDCA19 || isAbleToBuyDCA20 || isAbleToBuyDCA21 || isAbleToSellMore022 || isAbleToSellMore033 || isAbleToBuyMore03 || isAbleToBuyCondition ||  isAbleToBuyCondition1 ||  isAbleToCutLossSell;
        if (isAbleToSell) direction = "SELL";
        if (isAbleToBuy) direction = "BUY";
        if (direction === "") continue;
        if (isAbleToSell) {
  if (isAbleToFirstSell) {
    quantity = quantityStart;
    reason = `Ban lan dau`;
  } else if (isAbleToSellMore00) {
    quantity = symbolPositionAmtNumber;
    reason = `Cat lo ${symbolPositionUnrlPnlNumber}`;
  } else if (isAbleToSellMore001) {
    quantity = -symbolPositionAmtNumber * 10;
    reason = `DCA Am`;
  } else if (isAbleToSellMore0011) {
    quantity = -symbolPositionAmtNumber * 5;
    reason = `DCA Am 2`;
  } else if (isAbleToSellMore00111) {
    quantity = -symbolPositionAmtNumber * 3;
    reason = `DCA Am 3`;
  } else if (isAbleToSellMore02) {
    quantity = quantityStart;
    reason = `DCA Sell`;
  } else if (isAbleToSellMore03) {
    quantity = quantityStart;
    reason = `DCA Sell 1%`;
  } else if (isAbleToSellCondition) {
    quantity = symbolPositionAmtNumber;
    reason = `Cut Loss Buy`;
  } else if (isAbleToBuyMore022) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (isAbleToBuyMore022a) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (isAbleToBuyMore022b) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30do) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30doa) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30dob) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30doc) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30dod) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30doe) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30dof) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30dog) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30doh) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30doi) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30doj) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30do1) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30do2) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30do3) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30do4) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (chotlai30do5) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `TAKE_PRFT: ${symbolPositionUnrlPnlNumber} < ${symbolMaxPnlStartNumber}`;
  } else if (isAbleToBuyMore033) {
    quantity = symbolPositionAmtNumber;
    reason = `Take Prf 50% > 4`;
  } else if (isAbleToSellCondition1) {
    quantity = symbolPositionAmtNumber;
  } else if (isAbleToCutLossBuy) {
    quantity = symbolPositionAmtNumber;
    isSymbolAbleTakeProfit = true;
    reason = `Cut loss BUY - ${symbolPositionUnrlPnlNumber}`;
  } else if (chotlai2) {
    quantity = symbolPositionAmtNumber;
    reason = `Chot Lai Buy ${symbolPositionUnrlPnlNumber}`;
  }
}
        if (isAbleToBuy) {
  if (isAbleToFirstBuy || isAbleToFirstBuy1) {
    quantity = quantityStart;
    reason = `Mua lan dau`;
  } else if (isAbleToBuyMore00) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am`;
  } else if (isAbleToBuyMoream1) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am 1`;
  } else if (isAbleToBuyMoream2) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am 2`;
  } else if (isAbleToBuyMoream3) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am 3`;
  } else if (isAbleToBuyMoream4) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am 4`;
  } else if (isAbleToBuyMoream5) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am 5`;
  } else if (isAbleToBuyMoream6) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am 6`;
  } else if (isAbleToBuyMoream7) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am 7`;
  } else if (isAbleToBuyMoream8) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am 8`;
  } else if (isAbleToBuyMoream9) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am 9`;
  } else if (isAbleToBuyMore00am) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am`;
  } else if (isAbleToBuyMore001) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am`;
  } else if (isAbleToBuyMore0011) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am 2`;
  } else if (isAbleToBuyMore00111) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Am 3`;
  } else if (isAbleToBuyMore02) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Buy`;
  } else if (isAbleToBuyMore03) {
    quantity = symbolPositionAmtNumber;
    reason = `DCA Buy 5%`;
  } else if (isAbleToBuyDCA1) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 1`;
  } else if (isAbleToBuyDCA2) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 2`;
  } else if (isAbleToBuyDCA3) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 3`;
  } else if (isAbleToBuyDCA4) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 4`;
  } else if (isAbleToBuyDCA5) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 5`;
  } else if (isAbleToBuyDCA6) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 6`;
  } else if (isAbleToBuyDCA7) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 7`;
  } else if (isAbleToBuyDCA8) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 8`;
  } else if (isAbleToBuyDCA9) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 9`;
  } else if (isAbleToBuyDCA10) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 10`;
  } else if (isAbleToBuyDCA11) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 11`;
  } else if (isAbleToBuyDCA12) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 12`;
  } else if (isAbleToBuyDCA13) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 13`;
  } else if (isAbleToBuyDCA14) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 14`;
  } else if (isAbleToBuyDCA15) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 15`;
  } else if (isAbleToBuyDCA16) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 16`;
  } else if (isAbleToBuyDCA17) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 17`;
  } else if (isAbleToBuyDCA18) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 18`;
  } else if (isAbleToBuyDCA19) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 19`;
  } else if (isAbleToBuyDCA20) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 20`;
  } else if (isAbleToBuyDCA21) {
    quantity = symbolPositionAmtNumber * 1;
    reason = `DCA Duong 21`;
  } else if (isAbleToBuyCondition) {
    quantity = -symbolPositionAmtNumber;
    reason = `Cut Loss Sell`;
  } else if (isAbleToSellMore022) {
    quantity = -symbolPositionAmtNumber;
    reason = `Take Prf 50%`;
  } else if (isAbleToSellMore033) {
    quantity = -symbolPositionAmtNumber;
    reason = `Take Prf 50% > 4`;
  } else if (isAbleToBuyCondition1) {
    quantity = -symbolPositionAmtNumber;
  } else if (isAbleToCutLossSell) {
    quantity = -symbolPositionAmtNumber;
    reason = `Cut loss Sell`;
  } else if (chotlai1) {
    quantity = -symbolPositionAmtNumber;
    reason = `Chot lai Sell ${symbolPositionUnrlPnlNumber}`;
  }
}
        const precision = exchangeInfoSymbolsMap[symbol]?.quantityPrecision;
        const orderQtyValid = (0, helper_2.validateAmount)(quantity, precision);
        // make add el
        const arbitraryId = (0, uuid_1.v4)();
        orderInfos.push({
          arbitraryId: arbitraryId,
          currentQty: symbolPositionAmt,
          percentChange: percentChange.toString(),
          price: currMarketPriceNumber.toString(),
          reason: reason,
          isTakePrft: isSymbolAbleTakeProfit,
          quantity: orderQtyValid,
          side: direction,
          symbol: symbol,
        });
      } catch (error) {
        this.logger.saveError(error);
      }
    }
    return orderInfos;
  }
  async closeOpeningChain(id, stop_reason = null) {
    await market_order_chain_service_1.default.update({ id, stop_reason, status: "closed" });
  }
  /**
   * serve controller: get auto-active status is on or not
   */
  getAutoActiveStatus() {
    return this.isAutoActiveOn;
  }
  async startAutoActive() {
    // throw if is auto-active is already turned on
    if (this.isAutoActiveOn === true) throw new Error("BOT_PROD: auto-active already TURNED_ON !");
    // get auto-active config from database
    const autoActiveConfig = await auto_active_config_service_1.default.getOne();
    this.autoActiveConfig = autoActiveConfig;
    // toggle auto-active status
    this.isAutoActiveOn = true;
    // set interval to check
    this.createAutoActiveInterval();
    // logger
    this.logger.debugAndLog("BOT_PROD: auto-active now is turned on!");
  }
  /**
   * if bot is activating => autoActiveConfig may be nullish
   * if bot is deactivating => autoActiveConfig alse may be nullish
   */
  stopAutoActive() {
    // throw if is auto-active is already turned off
    if (this.isAutoActiveOn === false) throw new Error("BOT_PROD: auto-active already TURNED_OFF !");
    // clear interval if exist
    clearInterval(this.autoActiveInterval ?? undefined);
    // update auto-active status
    this.isAutoActiveOn = false;
    // destructure autoActiveConfig
    this.autoActiveConfig = null;
    // logger
    this.logger.debugAndLog("BOT_PROD: auto-active now is turned off!");
  }
  createAutoActiveInterval() {
    this.autoActiveInterval = setInterval(() => this.tickAutoActiveCheck(), 1000);
    // logger
    this.logger.debugAndLog("BOT_PROD: auto-active interval be setted, checking BTC prices condition!");
  }
  async tickAutoActiveCheck() {
    console.log("check func running");
    // not allow active if bot already activating
    const isBotActivating = this.getActiveStatus();
    if (isBotActivating) return;
    try {
      // get data, calculate price
      const klines = await this.binanceService.getMarketPriceKlines();
      const maxPrice = (0, helper_2.maxMarketPriceKlineFromArray)(klines);
      const currPrice = (0, helper_2.currentMarketPriceKlineFromArray)(klines);
      console.log(`fetching btc prices!, max: ${maxPrice}, curr: ${currPrice}, descrease: ${currPrice - maxPrice}`);
      // emit data to client to show price change realtime
      global.wsServerInstance.emit("auto-active-check", { maxPrice, currPrice });
      // check if have config or not
      if (!this.autoActiveConfig) return;
      // decide whether or not condition reach
      const decreasePrice = maxPrice - currPrice;
      const decreasePriceToActive = this.autoActiveConfig.auto_active_decrease_price;
      const decreasePriceToActiveNumber = parseFloat(decreasePriceToActive);
      const isAbleToActive = decreasePrice <= decreasePriceToActiveNumber;
      // activate bot
      if (isAbleToActive) {
        const activeReason = `BTCUSDT market price - Now: ${currPrice}, Max: ${maxPrice}`;
        // call active method
        this.activate({ ...this.autoActiveConfig, status: "open", start_reason: activeReason, total_balance_start: "0.00", price_start: "0.00" });
        // emit to client
        global.wsServerInstance.emit("bot-active", `BOT_PROD: auto activated with reason: ${activeReason}`);
        // logger
        this.logger.debugAndLog(`BOT_PROD: auto activated with reason: ${activeReason}`);
      }
    } catch (error) {
      this.logger.saveError(error);
    }
  }
  updatePnlToSop(chainId, pnl) {
    // check chain_id valid or not
    const openingChainId = this.botCache.getBotConfig().id;
    if (chainId !== openingChainId) throw new Error(`BOT_PROD: unvalid chainId = ${chainId}, botConfig chainId in cache: ${openingChainId}`);
    this.botCache.updateBotConfig("pnl_to_stop", pnl);
    // logger to guarantee
    this.logger.log(`BOT_PROD: bot config pnl_to_stop updated, new value = ${this.botCache.getBotConfig().pnl_to_stop}`);
  }
}
exports.Bot = Bot;